import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { CapturedCandidate } from "../engine/learning.js";
import { screenForStorage } from "../engine/redact.js";

interface FileChange {
  path: string;
  added: number | null;
  removed: number | null;
}
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const revisionsAllowed = /^(?:HEAD|[0-9a-f]{7,64})$/i;
const maxListedFiles = 200;

function readGit(cwd: string, args: string[]): string {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };
  const result = spawnSync("git", ["--no-pager", "--no-replace-objects", ...args], {
    cwd, env, encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Git could not read the selected local commit or its diff.");
  return result.stdout;
}

function readChanges(cwd: string, revision: string) {
  if (!revisionsAllowed.test(revision)) throw new Error("Use HEAD or a Git commit ID.");
  const sha = readGit(cwd, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]).trim();
  if (!objectId.test(sha)) throw new Error("Git did not return a commit ID.");

  const parents = readGit(cwd, ["show", "-s", "--format=%P", sha, "--"]).trim();
  const parent = parents.split(" ")[0] || null;
  if (parent !== null && !objectId.test(parent)) throw new Error("Git did not return a valid parent.");
  const stdout = readGit(cwd, [
    "diff-tree", "--root", "--no-commit-id", "--numstat", "-z", "-r", "--no-renames", "--no-ext-diff",
    "--no-textconv", ...(parent ? [parent, sha] : [sha]), "--",
  ]);

  const files: FileChange[] = [];
  let fileCount = 0;
  let binaryFiles = 0;
  let addedLines = 0;
  let removedLines = 0;
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    const entry = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!entry) throw new Error("Git returned an invalid diff statistic.");
    const added = entry[1] === "-" ? null : Number(entry[1]);
    const removed = entry[2] === "-" ? null : Number(entry[2]);
    fileCount++;
    if (added === null || removed === null) binaryFiles++;
    addedLines += added ?? 0;
    removedLines += removed ?? 0;
    if (files.length < maxListedFiles) {
      const screened = screenForStorage(entry[3]);
      if (!screened.refuse) files.push({ path: screened.content, added, removed });
    }
  }
  return { sha, parent, fileCount, binaryFiles, addedLines, removedLines, files, omittedFiles: fileCount - files.length };
}

export function captureGitDiffs(cwd: string, revisions: string[], now = Date.now()) {
  const reports: ReturnType<typeof readChanges>[] = [];
  const skipped: { revision: string; reason: string }[] = [];
  const candidates: CapturedCandidate[] = [];
  const seen = new Set<string>();
  for (const revision of revisions) {
    try {
      const report = readChanges(cwd, revision);
      if (seen.has(report.sha)) continue;
      seen.add(report.sha);
      reports.push(report);
      const { sha, fileCount, addedLines, removedLines, binaryFiles } = report;
      const content = `Git commit ${sha} changed ${fileCount} files, adding ${addedLines} text lines and removing ${removedLines} text lines. Binary changes: ${binaryFiles}.`;
      const digest = createHash("sha256").update(content).digest("hex");
      candidates.push({
        id: `cand_${digest.slice(0, 16)}`,
        content,
        provenance: `git:${sha}`,
        confidence: 0.5,
        because: "file and line counts from a local Git diff",
        state: "candidate",
        established_by: [],
        digest,
        captured_at: new Date(now).toISOString(),
      });
    } catch (error) {
      skipped.push({
        revision: revisionsAllowed.test(revision) ? revision : "(invalid revision)",
        reason: error instanceof Error ? error.message : "could not read the Git diff",
      });
    }
  }
  return { reports, skipped, candidates };
}
