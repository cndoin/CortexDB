/**
 * Re-point an annotated tag at a new commit through the REST API.
 *
 * WHY. `git push` cannot reach GitHub from this machine right now (TLS handshake failures on
 * both the schannel and OpenSSL backends, while the REST API works fine). The release tag was
 * created on 6c1a349, and three commits landed after it:
 *
 *   c484369  link OpenForge-30
 *   831dff4  fix two latency paragraphs that quoted pre-pruning numbers
 *   66c055f  fix the CSR performance test, which was asserting machine speed
 *
 * Shipping v1.0.0 on 6c1a349 would publish a README with wrong p99 figures and a test that
 * fails on some runners. The tag has to move.
 *
 * This creates a NEW annotated tag object pointing at the chosen commit and force-updates the
 * ref. The old tag object is left in the repository as an unreferenced object, so nothing is
 * destroyed -- but `v1.0.0` will resolve to the new commit.
 *
 * Usage: node scripts/move-tag.mjs v1.0.0 <commit-sha> [--dry-run]
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const REPO = "cndoin/CortexDB";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((a) => !a.startsWith("--"));

const tagName = positional[0];
const targetSha = positional[1] ?? "66c055ff5b5e50ad0305019e921d97877e05a11e";

if (!tagName) {
  console.error("usage: node scripts/move-tag.mjs <tag> <commit-sha> [--dry-run]");
  process.exit(1);
}

const token = (() => {
  const r = spawnSync("git", ["credential", "fill"], {
    input: "protocol=https\nhost=github.com\n\n",
    encoding: "utf8",
  });
  const m = /^password=(.+)$/m.exec(r.stdout);
  return m ? m[1].trim() : null;
})();

if (!token) {
  console.error("no GitHub credential available");
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "cortexdb-move-tag",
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
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  return body;
};

// The annotated tag's message, taken from the local tag object so the release notes stay the
// source of truth rather than being retyped here.
const tagMessage = spawnSync("git", ["tag", "-l", "--format=%(contents)", tagName], {
  encoding: "utf8",
}).stdout.trim();

if (tagMessage.length === 0) {
  console.error(`local tag "${tagName}" has no message; refusing to create an empty one`);
  process.exit(1);
}

console.log(`tag:      ${tagName}`);
console.log(`target:   ${targetSha}`);
console.log(`message:  ${tagMessage.split("\n")[0]}`);
console.log(`          (${tagMessage.split("\n").length} lines)`);

const commit = await api(`/repos/${REPO}/git/commits/${targetSha}`);
console.log(`\ncommit verified: ${commit.sha.slice(0, 8)} — ${commit.message.split("\n")[0]}`);

const parentComparison = await api(
  `/repos/${REPO}/compare/${commit.parents[0].sha}...${commit.sha}`
);
console.log(`changed files: ${(parentComparison.files ?? []).length}`);

if (dryRun) {
  console.log("\ndry run: nothing written");
  process.exit(0);
}

// Create the new annotated tag object.
const tagObject = await api(`/repos/${REPO}/git/tags`, {
  method: "POST",
  body: JSON.stringify({
    tag: tagName,
    message: tagMessage,
    object: commit.sha,
    type: "commit",
    tagger: {
      name: "lindz",
      email: "121801556+cndoin@users.noreply.github.com",
      date: new Date().toISOString(),
    },
  }),
});

console.log(`\nnew tag object: ${tagObject.sha}`);

// Move the ref. `force` is required because the tag already exists and points elsewhere.
// This is the operation a plain `git push -f` would perform.
await api(`/repos/${REPO}/git/refs/tags/${tagName}`, {
  method: "PATCH",
  body: JSON.stringify({ sha: tagObject.sha, force: true }),
});

console.log(`moved tag ${tagName} -> ${tagObject.sha}`);

const check = await api(`/repos/${REPO}/git/ref/tags/${tagName}`);
const resolved = await api(`/repos/${REPO}/git/tags/${check.object.sha}`);
console.log(`\nverified: ${tagName} -> commit ${resolved.object.sha}`);
console.log(`          ${resolved.object.sha === commit.sha ? "MATCHES target" : "MISMATCH"}`);
