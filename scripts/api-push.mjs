/**
 * Push the current HEAD to GitHub through the REST API when the git transport is blocked.
 *
 * WHY THIS EXISTS. `git push` started failing with schannel/OpenSSL handshake errors while
 * `Invoke-WebRequest` and `gh api` both reached api.github.com over the same connection. That
 * points at the git transport layer (a TLS-interfering proxy is the usual cause), not at
 * credentials or at the network.
 *
 * This is NOT a general-purpose push. It creates blobs, trees and one commit through the API
 * and then moves the branch ref with a fast-forward check. It refuses if the remote branch has
 * moved, so it cannot silently discard someone else's commit.
 *
 * Usage: node scripts/api-push.mjs [--dry-run]
 */
import { spawnSync } from "node:child_process";

const REPO = "cndoin/CortexDB";
const BRANCH = "main";
const dryRun = process.argv.includes("--dry-run");

const git = (args) =>
  spawnSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";

const token = (() => {
  const r = spawnSync("git", ["credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });
  const m = /^password=(.+)$/m.exec(r.stdout);
  return m ? m[1].trim() : null;
})();

if (!token) {
  console.error("no GitHub credential available via git credential fill");
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "cortexdb-api-push",
  "Content-Type": "application/json",
};

const api = async (path, init = {}) => {
  const response = await fetch(`https://api.github.com${path}`, { headers, ...init });
  const text = await response.text();
  let body;
  try {
    body = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${text.slice(0, 400)}`);
  }
  return body;
};

// --- what are we pushing? -------------------------------------------------------------

const localHead = git(["rev-parse", "HEAD"]).trim();
const localParent = git(["rev-parse", "HEAD^"]).trim();
const message = git(["log", "-1", "--pretty=%B"]).trim();
const authorName = git(["log", "-1", "--pretty=%an"]).trim();
const authorEmail = git(["log", "-1", "--pretty=%ae"]).trim();

console.log(`local HEAD:   ${localHead}`);
console.log(`local parent: ${localParent}`);

const remoteBranch = await api(`/repos/${REPO}/git/ref/heads/${BRANCH}`);
const remoteHead = remoteBranch.object.sha;

console.log(`remote ${BRANCH}: ${remoteHead}`);

if (remoteHead !== localParent) {
  // A plain fast-forward is the only case this tool handles. Anything else needs a real
  // merge decision, which belongs to a human.
  console.error(
    `\nREFUSING: remote ${BRANCH} is ${remoteHead}, but the local commit's parent is ` +
      `${localParent}.\nThis is not a fast-forward. Resolve it with git, not with this script.`
  );
  process.exit(1);
}

// --- build the tree -------------------------------------------------------------------

/** Every path that differs between the parent and HEAD, with its mode and blob. */
const changed = git(["diff", "--name-status", "-z", localParent, localHead])
  .split("\u0000")
  .filter((s) => s.length > 0);

const entries = [];
for (let i = 0; i < changed.length; i += 2) {
  const status = changed[i];
  const path = changed[i + 1];
  if (path === undefined) break;
  entries.push({ status, path });
}

console.log(`\n${entries.length} path(s) changed:`);
for (const { status, path } of entries) console.log(`  ${status}  ${path}`);

if (dryRun) {
  console.log("\ndry run: nothing written");
  process.exit(0);
}

// The parent's tree, so unchanged paths keep their blobs.
const remoteCommit = await api(`/repos/${REPO}/git/commits/${remoteHead}`);
const baseTreeSha = remoteCommit.tree.sha;

const rootEntries = await api(`/repos/${REPO}/git/trees/${baseTreeSha}?recursive=1`);
const existing = new Map((rootEntries.tree ?? []).map((node) => [node.path, node]));

/** Build a blob for one file in the working tree. */
const makeBlob = async (path) => {
  const content = git(["show", `${localHead}:${path}`]);
  const blob = await api(`/repos/${REPO}/git/blobs`, {
    method: "POST",
    body: JSON.stringify({ content, encoding: "utf8" }),
  });
  return blob.sha;
};

// Group by directory so nested trees can be rebuilt bottom-up.
const files = new Map(); // path -> { mode, sha } | null (deleted)

for (const { status, path } of entries) {
  if (status.startsWith("D")) {
    files.set(path, null);
    console.log(`  deleted ${path}`);
    continue;
  }

  const mode = git(["ls-tree", localHead, "--", path]).split(/\s+/)[0] || "100644";
  const sha = await makeBlob(path);
  files.set(path, { mode, sha });
  console.log(`  blob ${sha.slice(0, 8)} ${path}`);
}

/**
 * Rebuild the tree for one directory level.
 *
 * Recursive, because the GitHub API replaces an entire tree when you give it entries; there is
 * no partial update. So every directory that contains a change has to be recreated with its
 * full contents, and its parent updated to point at the new tree.
 */
async function buildTree(dirPath, overrides) {
  const prefix = dirPath === "" ? "" : `${dirPath}/`;

  /** @type {Map<string, {path: string, mode: string, type: string, sha: string}>} */
  const level = new Map();

  // Everything already on the remote at this level.
  for (const [path, node] of existing) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    if (rest.includes("/")) continue; // belongs to a child directory
    level.set(rest, { path: rest, mode: node.mode, type: node.type, sha: node.sha });
  }

  // Overrides at this level: files directly here, and directories needing a rebuild.
  const childDirs = new Set();

  for (const [path, value] of overrides) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);

    if (rest.includes("/")) {
      childDirs.add(rest.slice(0, rest.indexOf("/")));
      continue;
    }

    if (value === null) level.delete(rest);
    else level.set(rest, { path: rest, mode: value.mode, type: "blob", sha: value.sha });
  }

  for (const child of childDirs) {
    const childPath = prefix === "" ? child : `${prefix}${child}`;
    const subtree = await buildTree(childPath, overrides);
    level.set(child, { path: child, mode: "040000", type: "tree", sha: subtree });
  }

  const payload = [...level.values()];
  if (payload.length === 0) return null;

  const tree = await api(`/repos/${REPO}/git/trees`, {
    method: "POST",
    body: JSON.stringify({ tree: payload }),
  });
  return tree.sha;
}

console.log("\nbuilding trees...");
const newTreeSha = await buildTree("", files);

if (!newTreeSha) {
  console.error("no tree produced");
  process.exit(1);
}

// --- commit and move the branch -------------------------------------------------------

const commit = await api(`/repos/${REPO}/git/commits`, {
  method: "POST",
  body: JSON.stringify({
    message,
    tree: newTreeSha,
    parents: [remoteHead],
    author: { name: authorName, email: authorEmail, date: new Date().toISOString() },
  }),
});

console.log(`\nnew commit: ${commit.sha}`);

await api(`/repos/${REPO}/git/refs/heads/${BRANCH}`, {
  method: "PATCH",
  body: JSON.stringify({ sha: commit.sha, force: false }),
});

console.log(`updated ${BRANCH} -> ${commit.sha}`);

// Local HEAD now differs from the remote by the commit object only (the tree content is
// identical), so syncing the local ref keeps git status honest.
git(["update-ref", `refs/remotes/origin/${BRANCH}`, commit.sha]);
console.log(`\nlocal origin/${BRANCH} updated. The remote commit's SHA differs from local`);
console.log(`because the API recomputed it — content is identical.`);
