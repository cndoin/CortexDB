/**
 * Markdown round-trip fidelity (module 18's Markdown import/export, module 20's coverage gate).
 *
 * WHY THE ALIASES AND THE INVALIDATION LINE MATTER. Markdown is the format a human edits, so the parser accepts several
 * spellings for the same field -- `guardrail` or `is_guardrail`, `type` or `memory_type`, `invalidated` or
 * `invalidated_at`. Each alias is a separate branch, and a branch nobody tests is a branch that silently stops
 * accepting one spelling. A user who writes `guardrail: true` and finds their rule demoted to a fact has hit exactly
 * that bug.
 *
 * THE INVALIDATION LINE IS THE SUBTLE ONE. A fact withdrawn by feedback keeps its history, and `invalidated_at` is what
 * records that. Dropping it from the export would lose the difference between "was never withdrawn" and "was
 * withdrawn at some instant" -- and no error would appear anywhere.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

// MEASURED: the exports are `exportMarkdown` / `importMarkdown`, and the import result is `{ facts, warnings }` --
// not `{ nodes }`. I wrote the test against names I expected rather than the ones the module has, which is the third
// time this session that guessing a name cost a run.
import { exportMarkdown, importMarkdown } from "../src/storage/markdown.js";
import { makeNode } from "../src/engine/node.js";

describe("every alias the parser accepts survives a round trip", () => {
  it("reads `guardrail` and `is_guardrail` as the same field", () => {
    // Two spellings, one meaning. A rule imported with either must still be a rule: a demoted constraint protects
    // nothing, and the demotion produces no error.
    // MEASURED: the parser reads list items only under a `##` section. `# A rule` is the document TITLE, so my first
    // fixtures parsed to zero facts and the assertions compared undefined to a value.
    const short = importMarkdown(`## Rules\n\n- a rule\n  - guardrail: true\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);
    const long = importMarkdown(`## Rules\n\n- a rule\n  - is_guardrail: true\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);

    assert.equal(short.facts.length, 1);
    assert.equal(short.facts[0].is_guardrail, true, "the short spelling must set the flag");
    assert.equal(long.facts[0].is_guardrail, true, "and so must the long one");
  });

  it("reads `guardrail: false` as false rather than as truthy", () => {
    // `value.toLowerCase() === "true"` is the branch that makes this correct. A naive truthiness check would read the
    // string "false" as true and promote a fact into a constraint.
    const parsed = importMarkdown(`## Facts\n\n- not a rule\n  - guardrail: false\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);
    assert.equal(parsed.facts[0].is_guardrail, false);
  });

  it("reads `type` and `memory_type` as the same field", () => {
    const short = importMarkdown(`## Facts\n\n- a fact\n  - type: EPISODIC\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);
    const long = importMarkdown(`## Facts\n\n- a fact\n  - memory_type: EPISODIC\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);

    assert.equal(short.facts[0].memory_type, "EPISODIC");
    assert.equal(long.facts[0].memory_type, "EPISODIC");
  });

  it("reads `invalidated` and `invalidated_at` as the same field", () => {
    const short = importMarkdown(`## Facts\n\n- a fact\n  - invalidated: 2026-03-01T00:00:00.000Z\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);
    const long = importMarkdown(`## Facts\n\n- a fact\n  - invalidated_at: 2026-03-01T00:00:00.000Z\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);

    assert.equal(short.facts[0].invalidated_at, "2026-03-01T00:00:00.000Z");
    assert.equal(long.facts[0].invalidated_at, "2026-03-01T00:00:00.000Z");
  });

  it("reads `source` and `source_authority` as the same field", () => {
    // The authority is what decides whether a memory may become a guardrail, so a spelling that failed to set it would
    // leave an AI-inferred fact looking user-stated -- the exact confusion the field exists to prevent.
    const short = importMarkdown(`## Facts\n\n- a fact\n  - source: USER_STATED\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);
    const long = importMarkdown(`## Facts\n\n- a fact\n  - source_authority: USER_STATED\n  - valid_from: 2026-01-01T00:00:00.000Z\n`);

    assert.equal(short.facts[0].source_authority, "USER_STATED");
    assert.equal(long.facts[0].source_authority, "USER_STATED");
  });
});

describe("a withdrawn fact keeps that fact across the round trip", () => {
  it("emits and re-reads invalidated_at", () => {
    // The line the coverage report showed as never executed. Without it, a fact withdrawn by feedback would export as
    // one that was never withdrawn -- and nothing would report the loss.
    const node = makeNode({
      id: "mem_w",
      content: "the staging database is on db-3",
      valid_from: "2026-01-01T00:00:00.000Z",
      invalidated_at: "2026-03-01T00:00:00.000Z",
    });
    const markdown = exportMarkdown([node], { includeIds: true }).markdown;
    assert.match(markdown, /invalidated_at: 2026-03-01T00:00:00\.000Z/);

    const parsed = importMarkdown(markdown);
    assert.equal(parsed.facts[0].invalidated_at, "2026-03-01T00:00:00.000Z");
  });

  it("omits the line for a fact that was never withdrawn", () => {
    // An `invalidated_at: null` line would be noise at best; at worst a reader would take it for a real instant.
    const node = makeNode({ id: "mem_n", content: "a live fact", invalidated_at: null });
    const markdown = exportMarkdown([node], { includeIds: true }).markdown;
    assert.equal(/invalidated_at/.test(markdown), false);
  });

  it("carries valid_to when a fact is closed, and omits it when open", () => {
    // Both branches of the same pair of conditions on line 117.
    const closed = exportMarkdown(
      [makeNode({ id: "c", content: "x", valid_to: "2026-02-02T00:00:00.000Z" })],
      { includeIds: true },
    ).markdown;
    assert.match(closed, /valid_to: 2026-02-02T00:00:00\.000Z/);

    const open = exportMarkdown([makeNode({ id: "o", content: "x", valid_to: null })], { includeIds: true }).markdown;
    assert.equal(/valid_to/.test(open), false);
  });

  it("an empty `to:` is read back as open rather than as an empty instant", () => {
    // `valid_to = ""` would make `Date.parse("")` NaN, and a NaN end makes every interval comparison false -- a fact
    // that is never true. The parser maps "" to undefined for exactly this reason.
    const parsed = importMarkdown(`## Facts\n\n- a fact\n  - valid_from: 2026-01-01T00:00:00.000Z\n  - to:\n`);
    assert.equal(parsed.facts[0].valid_to, undefined);
  });
});

describe("ids are optional and reported when omitted", () => {
  it("includes the id line unless it is explicitly suppressed", () => {
    // MEASURED: `includeIds` defaults to TRUE. I asserted the opposite -- the hazard of reading a docstring and
    // writing the test from it instead of from `options.includeIds ?? true`.
    const byDefault = exportMarkdown([makeNode({ id: "mem_q", content: "a fact" })]).markdown;
    assert.match(byDefault, /id: mem_q/, "the default carries the id, because a backup needs it");

    // Suppressing it is for a human-edited file where maintaining uuids is noise.
    const suppressed = exportMarkdown([makeNode({ id: "mem_q", content: "a fact" })], { includeIds: false }).markdown;
    assert.equal(/id: mem_q/.test(suppressed), false);
  });

  it("includes the id line when asked, and reads it back", () => {
    // Needed for a lossless round trip, which is what a backup wants.
    const node = makeNode({ id: "mem_q", content: "a fact" });
    const markdown = exportMarkdown([node], { includeIds: true }).markdown;
    assert.match(markdown, /id: mem_q/);

    const parsed = importMarkdown(markdown);
    assert.equal(parsed.facts[0].id, "mem_q");
  });
});

describe("content that Markdown could mangle is preserved", () => {
  it("round-trips a heading marker inside content", () => {
    // A fact beginning with `#` would be read back as a heading rather than a fact, so the exporter has to escape or
    // the parser has to be strict. Either way the text must come back identical.
    const original = "never deploy # 1 on a Friday";
    const markdown = exportMarkdown([makeNode({ id: "h", content: original })], { includeIds: true }).markdown;
    const parsed = importMarkdown(markdown);
    assert.equal(parsed.facts[0].content, original);
  });

  it("round-trips content containing a list dash", () => {
    const original = "the rule is - no exceptions - for production";
    const markdown = exportMarkdown([makeNode({ id: "d", content: original })], { includeIds: true }).markdown;
    assert.equal(importMarkdown(markdown).facts[0].content, original);
  });

  it("collapses multi-line content to one line, and the format says so", () => {
    // MEASURED LIMITATION, not a bug to fix here: Markdown is a LINE-oriented format and this parser treats one list
    // item as one fact, so an embedded newline comes back as a space. The export result reports `lossy` and the file
    // header says "for human review and editing, not for backup. Use db-export for a lossless copy" -- this test pins
    // the behaviour so a future change either fixes it deliberately or keeps the promise honest.
    const original = "the deploy steps are:\n1. build\n2. test\n3. release";
    const exported = exportMarkdown([makeNode({ id: "m", content: original })], { includeIds: true });
    assert.ok(exported.lossy.length > 0, "the export must name what it cannot carry");

    const parsed = importMarkdown(exported.markdown);
    assert.equal(parsed.facts[0].content, "the deploy steps are: 1. build 2. test 3. release");
    // The important half: no line is lost, only the separator. A reader still gets every step, in order.
    assert.match(parsed.facts[0].content, /1\. build 2\. test 3\. release/);
  });
});
