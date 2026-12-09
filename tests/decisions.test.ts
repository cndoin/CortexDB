/**
 * Architecture decision records: the index must match the files, and every test a record cites must exist.
 *
 * WHY THIS FILE EXISTS. An ADR is a claim about the code, and a claim that silently stops being true is worse than no
 * claim — the reader trusts it precisely because it looks authoritative. Two failures are reachable the moment these are
 * written by hand:
 *
 *   1. A record is added and the index is not updated (or the reverse), so the front page misrepresents the contents.
 *   2. A record cites `tests/some.test.ts` that was renamed, deleted, or never existed. This is not hypothetical: the
 *      first draft of ADR-0003 cited `tests/compiler-budget.test.ts`, which does not exist, and cited it for the very
 *      property the record was written to argue for. The gap was only found by checking the paths.
 *
 * A third check is softer but worth having: every record must have the four sections, because a record without "what was
 * rejected" is a changelog entry wearing an ADR's filename.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DECISIONS = join(process.cwd(), "docs", "decisions");

const records = readdirSync(DECISIONS)
  .filter((name) => /^\d{4}-.+\.md$/.test(name))
  .sort();

const index = readFileSync(join(DECISIONS, "README.md"), "utf8");

describe("decision records", () => {
  it("has records at all, so the checks below are not vacuous", () => {
    assert.ok(records.length >= 10, `expected a body of records, found ${records.length}`);
  });

  it("numbers every record uniquely and in sequence", () => {
    const numbers = records.map((name) => Number(name.slice(0, 4)));
    assert.deepEqual(
      numbers,
      numbers.map((_, position) => position + 1),
      `record numbers must run 1..${records.length} with no gap and no reuse; got ${numbers.join(",")}`,
    );
  });

  it("lists every record in the index, and lists nothing that is not a record", () => {
    const linked = [...index.matchAll(/\]\((\d{4}-[^)]+\.md)\)/g)].map((match) => match[1]).sort();
    assert.deepEqual(
      linked,
      records,
      "the index and the directory must agree exactly: a record not in the index is unfindable, and an index entry " +
        "without a file is a broken link",
    );
  });

  it("cites only test files that exist", () => {
    // Paths are read out of the "Checked by" prose, which cites them as `tests/name.test.ts`.
    const missing: string[] = [];
    for (const name of records) {
      const body = readFileSync(join(DECISIONS, name), "utf8");
      for (const match of body.matchAll(/`((?:tests|src|sdk)\/[^`]+\.(?:ts|py|md))`/g)) {
        // Ignore paths that are clearly illustrative rather than citations.
        const path = match[1];
        if (!existsSync(join(process.cwd(), path)) && !existsSync(join(process.cwd(), "sdk", "python", path))) {
          missing.push(`${name} -> ${path}`);
        }
      }
    }
    assert.deepEqual(
      missing,
      [],
      `a record must cite evidence that exists; these do not:\n  ${missing.join("\n  ")}`,
    );
  });

  it("gives every record a status and the sections that make it a record", () => {
    const problems: string[] = [];
    for (const name of records) {
      const body = readFileSync(join(DECISIONS, name), "utf8");
      if (!/\*\*Status:\*\*\s*(accepted|superseded|deprecated|experimental)/.test(body)) {
        problems.push(`${name}: no usable Status line`);
      }
      for (const section of ["## Context", "## Decision", "## Consequences", "## Rejected alternatives"]) {
        if (!body.includes(section)) problems.push(`${name}: missing ${section}`);
      }
      // A record must actually reject something, or it is a changelog entry.
      const rejected = body.slice(body.indexOf("## Rejected alternatives"));
      if (rejected.replace("## Rejected alternatives", "").trim().length < 80) {
        problems.push(`${name}: Rejected alternatives is empty or too thin to be a real comparison`);
      }
    }
    assert.deepEqual(problems, [], `records are incomplete:\n  ${problems.join("\n  ")}`);
  });

  it("does not claim a status it does not have", () => {
    // Every record is currently accepted. If one is later superseded it must name its replacement, so this test is the
    // place that contract lives rather than a comment nobody reads.
    //
    // THE CHECK READS THE STATUS LINE, NOT THE WHOLE FILE. My first version searched the body for "superseded", which
    // matched the sentence explaining the status vocabulary in the index and in several records' prose, and reported a
    // failure for records that were not superseded at all. A status claim is what the Status line says; prose that
    // mentions the word is not a claim.
    for (const name of records) {
      const body = readFileSync(join(DECISIONS, name), "utf8");
      const status = body.match(/\*\*Status:\*\*\s*([^\n]+)/)?.[1] ?? "";
      if (/\bsuperseded\b/.test(status)) {
        assert.match(
          status,
          /superseded by ADR-\d{4}/,
          `${name} says "superseded" without naming the record that replaces it`,
        );
      }
    }
  });
});
