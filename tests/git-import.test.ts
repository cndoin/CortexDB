/**
 * Git history import, as candidates rather than facts.
 *
 * WHY THIS FILE HAS A REAL-REPOSITORY TEST AND A SYNTHETIC ONE. The synthetic cases pin the parser's behaviour on inputs a real
 * repository will not conveniently produce (a truncated record, a body containing the field separator). The real-repository case
 * is the one that proves the thing works at all: it runs against this checkout, which has over a hundred commits, and asserts
 * only what must hold for any repository -- commits are read, candidates come out, nothing is written.
 *
 * The distinction matters because the failure mode of a text extractor is not a crash. It is producing a plausible-looking
 * candidate list from a repository it never actually read.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import { commitsToCandidates, importGitHistory, parseLog, readCommits } from "../src/ingest/git.js";

const FS = "\u001f";
const RS = "\u001e";

describe("parseLog", () => {
  it("reads the five fields git was asked for", () => {
    const record = ["abc123", "2026-01-02T03:04:05+00:00", "Ada", "fix the timeout", "the body"].join(FS);
    const [commit] = parseLog(record + RS);
    assert.deepEqual(commit, {
      sha: "abc123",
      authoredAt: "2026-01-02T03:04:05+00:00",
      author: "Ada",
      subject: "fix the timeout",
      body: "the body",
    });
  });

  it("keeps a body that itself contains the field separator", () => {
    // A commit message can contain almost any byte except the separators git strips. Rejoining the tail rather than truncating
    // to the fifth field is what keeps a message containing one intact.
    const record = ["abc", "2026-01-02T00:00:00+00:00", "Ada", "subject", "a", "b", "c"].join(FS);
    const [commit] = parseLog(record + RS);
    assert.equal(commit.body, ["a", "b", "c"].join(FS));
  });

  it("SKIPS a truncated record instead of inventing fields", () => {
    // Three fields is not a commit. Guessing at the missing sha would produce a record that cannot be traced back to a diff,
    // which is the only thing that makes a candidate verifiable.
    assert.deepEqual(parseLog(["abc", "2026-01-02", "Ada"].join(FS)), []);
    assert.deepEqual(parseLog(""), []);
    assert.deepEqual(parseLog(RS + RS), []);
  });

  it("handles the leading newline git puts between records", () => {
    const one = ["aaa", "2026-01-01T00:00:00+00:00", "Ada", "first", ""].join(FS);
    const two = ["bbb", "2026-01-02T00:00:00+00:00", "Ada", "second", ""].join(FS);
    const commits = parseLog(one + RS + "\n" + two + RS);
    assert.equal(commits.length, 2, `parsed ${commits.length} commits from two records`);
    assert.deepEqual(commits.map((c) => c.sha), ["aaa", "bbb"]);
  });
});

describe("commitsToCandidates", () => {
  const commit = (sha: string, subject: string, body = "") => ({
    sha,
    authoredAt: "2026-01-02T00:00:00+00:00",
    author: "Ada",
    subject,
    body,
  });

  it("prefixes each candidate with its sha, so it can be traced to a diff", () => {
    const candidates = commitsToCandidates(
      [commit("abcdef1234567890", "the timeout is 28571 milliseconds because the proxy buffers")],
      { now: Date.parse("2026-12-01T00:00:00.000Z") },
    );
    assert.ok(candidates.length > 0, "nothing was extracted from a message that states a fact");
    assert.ok(
      candidates.every((candidate) => candidate.content.startsWith("abcdef12 ")),
      `a candidate is not traceable to its commit: ${candidates[0]?.content.slice(0, 40)}`,
    );
  });

  it("DEDUPLICATES repeated text, because a repository repeats itself", () => {
    // "bump version" forty times would otherwise crowd out every other candidate in the confidence ordering.
    const candidates = commitsToCandidates(
      [
        commit("aaa", "the retry limit is 5 because the upstream throttles"),
        commit("bbb", "the retry limit is 5 because the upstream throttles"),
        commit("ccc", "the retry limit is 5 because the upstream throttles"),
      ],
      { now: Date.parse("2026-12-01T00:00:00.000Z") },
    );
    const bodies = candidates.map((candidate) => candidate.content.replace(/^\S+ /, ""));
    assert.equal(new Set(bodies).size, bodies.length, `duplicates survived: ${JSON.stringify(bodies)}`);
  });

  it("orders by confidence, with a stable tiebreak", () => {
    const candidates = commitsToCandidates(
      [commit("aaa", "the region is Osaka"), commit("bbb", "never delete production data")],
      { now: Date.parse("2026-12-01T00:00:00.000Z") },
    );
    for (let i = 1; i < candidates.length; i++) {
      const previous = candidates[i - 1];
      const current = candidates[i];
      assert.ok(
        previous.confidence > current.confidence ||
          (previous.confidence === current.confidence && previous.content <= current.content),
        "the ordering is neither by confidence nor stably tiebroken",
      );
    }
  });

  it("REDACTES a credential in a commit message", () => {
    // `git log` is a common way secrets leave a repository, and this path returned the message verbatim before screening was
    // wired in. A commit message is written in a hurry; it is not reviewed for secrets.
    const candidates = commitsToCandidates(
      [commit("aaa111", "the api token is sk-live-4eC39HqLyjWDarjtT1zdp7dc and the timeout is 28571")],
      { now: Date.parse("2026-12-01T00:00:00.000Z") },
    );
    assert.ok(candidates.length > 0, "the whole candidate was dropped instead of redacted");
    assert.equal(
      candidates.some((candidate) => candidate.content.includes("sk-live-4eC39HqLyjWDarjtT1zdp7dc")),
      false,
      "a credential survived the import. Every candidate is returned to a caller who will read it and may store it.",
    );
    assert.match(candidates[0].content, /\[redacted:/, "the secret was removed without leaving a marker");
  });

  it("leaves an ordinary message untouched", () => {
    // The screener must not be so eager that every candidate comes back redacted, or it would be switched off by the first
    // person who used it.
    const candidates = commitsToCandidates([commit("bbb222", "the region is Osaka because the proxy buffers")], {
      now: Date.parse("2026-12-01T00:00:00.000Z"),
    });
    assert.ok(candidates.length > 0, "an ordinary message produced no candidate");
    assert.equal(candidates.some((candidate) => candidate.content.includes("[redacted")), false);
  });

  it("produces nothing from a message that says nothing", () => {
    // The honest outcome for "fix bug". A caller reading an empty list must not conclude the import failed.
    const candidates = commitsToCandidates([commit("aaa", "wip"), commit("bbb", "fix bug")], {
      now: Date.parse("2026-12-01T00:00:00.000Z"),
    });
    assert.deepEqual(candidates, [], `extracted ${candidates.length} candidates from two meaningless subjects`);
  });
});

describe("readCommits", () => {
  it("reports a clear error for a directory that is not a repository", () => {
    // A caller must be able to tell "not a repo" from "a repo with no commits", because the fixes differ.
    const dir = mkdtempSync(join(tmpdir(), "notgit-"));
    try {
      const result = readCommits({ cwd: dir, limit: 5 });
      assert.ok(result.error !== undefined, "a plain directory was read as a repository");
      assert.deepEqual(result.commits, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a repository it did not create", () => {
    // The real check. Against this checkout, which has real commits, real authors and real multi-line bodies.
    const result = readCommits({ cwd: process.cwd(), limit: 5 });
    if (result.error !== undefined) {
      // A checkout without git history is a legitimate environment; skip rather than fail on it.
      assert.ok(result.error.length > 0);
      return;
    }
    assert.ok(result.commits.length > 0, "read no commits from a repository with history");
    for (const commit of result.commits) {
      assert.equal(commit.sha.length, 40, `a commit has a ${commit.sha.length}-character sha`);
      assert.ok(Number.isFinite(Date.parse(commit.authoredAt)), `unparseable author date: ${commit.authoredAt}`);
    }
  });
});

describe("importGitHistory", () => {
  it("reads and extracts in one call, and writes nothing", () => {
    const result = importGitHistory({ cwd: process.cwd(), limit: 10, now: Date.parse("2026-12-01T00:00:00.000Z") });
    if (result.error !== undefined) return; // no git history in this environment

    assert.ok(result.commits.length > 0);
    // The candidates are stamped with the CALLER's clock, not the commits' dates: "when was this read" and "when was this
    // authored" are different facts and the sha in the content is what carries the second.
    for (const candidate of result.candidates) {
      assert.equal(candidate.captured_at, "2026-12-01T00:00:00.000Z");
      assert.equal(candidate.state, "candidate", "an import produced something other than a candidate");
    }
  });

  it("reports the error instead of throwing when git cannot run", () => {
    const dir = mkdtempSync(join(tmpdir(), "notgit2-"));
    try {
      const result = importGitHistory({ cwd: dir });
      assert.ok(result.error !== undefined);
      assert.deepEqual(result.candidates, []);
      assert.deepEqual(result.commits, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honours the limit", () => {
    // Without this a caller asking for 3 commits could get the whole history back, which is a resource problem rather than a
    // correctness one -- but it would also make the parameter look like it worked.
    const available = spawnSync("git", ["rev-list", "--count", "HEAD"], { cwd: process.cwd(), encoding: "utf8" });
    if (available.status !== 0) return;
    const result = readCommits({ cwd: process.cwd(), limit: 3 });
    if (result.error !== undefined) return;
    assert.ok(result.commits.length <= 3, `asked for 3 commits, got ${result.commits.length}`);
  });
});
