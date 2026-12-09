/**
 * Markdown import and export (module 18).
 *
 * WHAT THIS FORMAT IS FOR, AND WHAT IT IS NOT. It exists so a person can read what an agent remembered, correct it
 * in an editor, and put it back. That means the tests are about EDITING: prose added by hand, metadata spelled
 * differently, a fact moved between headings, a colon inside a fact's own text. A round trip through Markdown is a
 * human workflow, not a backup, and the format declares what it cannot carry rather than losing it quietly.
 *
 * Two properties are load-bearing and are asserted first:
 *   - STABLE ORDER, so `git diff` between two exports shows what changed instead of reshuffling every line.
 *   - THE LOSSY LIST IS POPULATED, so a caller cannot mistake this for a lossless copy.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { exportMarkdown, importMarkdown } from "../src/storage/markdown.js";
import { makeNode } from "../src/engine/node.js";

const BLOCKBACKUP = "never drop a table without a verified backup";

function corpus() {
  return [
    makeNode({
      id: "mem_region_osaka",
      content: "the primary region is Osaka",
      topic: "infra",
      valid_from: "2026-01-01T00:00:00.000Z",
    }),
    makeNode({
      id: "mem_region_tokyo",
      content: "the primary region was Tokyo",
      topic: "infra",
      valid_from: "2024-01-01T00:00:00.000Z",
      valid_to: "2026-01-01T00:00:00.000Z",
    }),
    makeNode({
      id: "mem_rule_backup",
      content: BLOCKBACKUP,
      is_guardrail: true,
      source_authority: "USER_STATED",
    }),
  ];
}

describe("the export is readable and stable", () => {
  it("declares what it cannot carry", () => {
    // The most important assertion in this file. A user who treats a Markdown export as a backup loses the
    // transaction clock and every edge weight. The `lossy` list is what makes that a stated limitation rather than
    // a discovery made during an incident.
    const result = exportMarkdown(corpus());
    assert.ok(result.lossy.length >= 3);
    assert.ok(result.lossy.some((item) => /transaction clock/.test(item)));
    assert.ok(result.lossy.some((item) => /edge weight/.test(item)));
    assert.ok(result.lossy.some((item) => /commit ledger/.test(item)));
  });

  it("says so in the rendered text, not only in the API result", () => {
    // A user reading the file never sees the return value. The warning has to be IN the document.
    const { markdown } = exportMarkdown(corpus());
    assert.match(markdown, /not for backup/);
    assert.match(markdown, /db-export/);
  });

  it("orders facts by topic then id, so a diff shows what changed", () => {
    // Insertion order would make every line move whenever one fact is written. Sorting is why this format is worth
    // preferring over JSON for review.
    const first = exportMarkdown(corpus()).markdown;
    // The same facts, shuffled.
    const shuffled = exportMarkdown([...corpus()].reverse()).markdown;
    assert.equal(first, shuffled, "the same facts must render identically regardless of input order");
  });

  it("groups guardrails under their own heading", () => {
    // A reader reviewing "what will stop me" wants the rules together, regardless of the topic each was filed
    // under.
    const { markdown } = exportMarkdown(corpus());
    assert.match(markdown, /## Rules/);
    const rulesSection = markdown.slice(markdown.indexOf("## Rules"));
    assert.ok(rulesSection.includes("never drop a table"));
  });

  it("can omit historical facts when the caller only wants current state", () => {
    // The option exists because "show me what is true now" is a different question from "hand me everything", and
    // a user reviewing current state does not want to scroll past a year of supersessions.
    const current = exportMarkdown(corpus(), { includeHistorical: false });
    assert.equal(current.exported, 2, "the superseded fact should be excluded");
    assert.equal(exportMarkdown(corpus()).exported, 3);
  });

  it("can omit ids for a human-facing view", () => {
    // An id is noise for a reader and essential for an importer. Exposing the choice is better than picking one.
    const withIds = exportMarkdown(corpus(), { includeIds: true }).markdown;
    const withoutIds = exportMarkdown(corpus(), { includeIds: false }).markdown;
    assert.ok(withIds.includes("mem_region_osaka"));
    assert.equal(withoutIds.includes("mem_region_osaka"), false);
  });
});

describe("the round trip preserves what the format can express", () => {
  it("recovers every fact with its content, id and metadata", () => {
    const original = corpus();
    const parsed = importMarkdown(exportMarkdown(original).markdown);

    assert.equal(parsed.facts.length, original.length);
    for (const fact of original) {
      const recovered = parsed.facts.find((candidate) => candidate.id === fact.id);
      assert.ok(recovered, `${fact.id} must survive the round trip`);
      assert.equal(recovered.content, String(fact.content));
    }
  });

  it("keeps a guardrail a guardrail", () => {
    // The failure that matters: a demoted rule stops reaching the constraints block, and the consequence is
    // invisible until a destructive action is allowed.
    const parsed = importMarkdown(exportMarkdown(corpus()).markdown);
    const rule = parsed.facts.find((fact) => fact.id === "mem_rule_backup")!;
    assert.equal(rule.is_guardrail, true);
    assert.equal(rule.source_authority, "USER_STATED");
  });

  it("keeps the validity interval", () => {
    // Without `valid_to` the superseded fact imports as still true, which is the exact error the bi-temporal design
    // exists to prevent.
    const parsed = importMarkdown(exportMarkdown(corpus()).markdown);
    const tokyo = parsed.facts.find((fact) => fact.id === "mem_region_tokyo")!;
    assert.equal(tokyo.valid_from, "2024-01-01T00:00:00.000Z");
    assert.equal(tokyo.valid_to, "2026-01-01T00:00:00.000Z");
  });

  it("produces no warnings for its own output", () => {
    // MEASURED DEFECT: the first version warned about line 4 of its OWN output, because the exporter's multi-line
    // HTML comment had its continuation line treated as ignored prose. A format that complains about itself teaches
    // the user to ignore warnings, which defeats the reporting the importer does.
    const parsed = importMarkdown(exportMarkdown(corpus()).markdown);
    assert.deepEqual(parsed.warnings, []);
  });
});

describe("the parser tolerates human editing", () => {
  it("accepts a hand-written fact with no metadata at all", () => {
    // The common case: someone adds a line they want remembered. Requiring ids would make the format useless for
    // that.
    const parsed = importMarkdown("## Notes\n\n- the staging deploy needs a manual approval\n");
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.facts[0].content, "the staging deploy needs a manual approval");
    assert.equal(parsed.facts[0].id, undefined);
    assert.deepEqual(parsed.warnings, []);
  });

  it("accepts metadata keys a person is likely to type", () => {
    // `source` for `source_authority`, `from`/`to` for the validity bounds, `guardrail` for `is_guardrail`. A format
    // that only accepted its own spelling would punish the user for editing it.
    const parsed = importMarkdown(
      [
        "## infra",
        "",
        "- the region is Osaka",
        "  - id: mem_x",
        "  - from: 2026-01-01T00:00:00.000Z",
        "  - source: USER_STATED",
        "  - guardrail: true",
        "",
      ].join("\n"),
    );
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.facts[0].valid_from, "2026-01-01T00:00:00.000Z");
    assert.equal(parsed.facts[0].source_authority, "USER_STATED");
    assert.equal(parsed.facts[0].is_guardrail, true);
  });

  it("treats a colon inside a fact as content, not as metadata", () => {
    // MEASURED: my first version used a length heuristic to decide whether a line was metadata. A fact like
    // "deploy rule: always tag before pushing" would have been misread. The key pattern is what decides it now.
    const parsed = importMarkdown("## infra\n\n- deploy rule: always tag before pushing\n");
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.facts[0].content, "deploy rule: always tag before pushing");
    assert.deepEqual(parsed.warnings, []);
  });

  it("reports prose rather than guessing it is a fact", () => {
    // A paragraph is a note to a human. Guessing which sentences are facts is the behaviour this engine refuses to
    // do elsewhere, and doing it here would import sentences the user never meant to store.
    const parsed = importMarkdown(
      ["## infra", "", "This is a note I wrote for myself.", "", "- the region is Osaka", ""].join("\n"),
    );
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0], /ignored non-list text/);
    assert.match(parsed.warnings[0], /line 3/);
  });

  it("reports an unknown metadata key instead of dropping it", () => {
    // A user who typed `importance: high` deserves to know it did not survive. Silently dropping it is how a
    // hand-written field disappears between export and import.
    const parsed = importMarkdown(
      ["## infra", "", "- the region is Osaka", "  - importance: high", ""].join("\n"),
    );
    assert.equal(parsed.facts.length, 1);
    assert.ok(parsed.warnings.some((warning) => /unknown metadata key "importance"/.test(warning)));
  });

  it("keeps a fact whose metadata appears before any list item out of the fact list", () => {
    // A stray metadata line with no parent fact must not become a fact with empty content.
    // MEASURED DEFECT: the first version stored this as a FACT whose content was "id: mem_orphan", inventing a
    // phantom memory out of a formatting mistake. A `key: value` line with no parent is now reported instead.
    const parsed = importMarkdown(["  - id: mem_orphan", "", "- a real fact", ""].join("\n"));
    assert.equal(parsed.facts.length, 1, "a stray metadata line must not become a fact");
    assert.equal(parsed.facts[0].content, "a real fact");
    assert.match(parsed.warnings[0], /metadata with no preceding fact/);
  });

  it("ignores headings and blockquotes without complaint", () => {
    const parsed = importMarkdown(
      ["# Title", "", "> a quoted line", "", "## Rules", "", "- never force-push to main", ""].join("\n"),
    );
    assert.equal(parsed.facts.length, 1);
    assert.deepEqual(parsed.warnings, []);
  });

  it("folds a multi-line fact into one line", () => {
    // The exporter replaces newlines with spaces, because a list item cannot span lines in this format. Asserting
    // the fold means an import cannot produce a fact that renders back as two.
    const original = [makeNode({ id: "mem_multi", content: "line one\nline two", topic: "infra" })];
    const { markdown } = exportMarkdown(original);
    const parsed = importMarkdown(markdown);
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.facts[0].content, "line one line two");
  });

  it("handles an empty document without throwing", () => {
    // "Back up an empty store" must be possible, and so must "I opened the file and deleted everything".
    const parsed = importMarkdown("");
    assert.deepEqual(parsed.facts, []);
    assert.deepEqual(parsed.warnings, []);
    assert.equal(exportMarkdown([]).exported, 0);
  });

  it("tolerates CRLF line endings", () => {
    // The exporter writes LF, but a file saved on Windows has CRLF, and a parser that split on "\n" only would leave
    // a stray "\r" on every id and timestamp.
    const parsed = importMarkdown("## infra\r\n\r\n- the region is Osaka\r\n  - id: mem_x\r\n");
    assert.equal(parsed.facts.length, 1);
    assert.equal(parsed.facts[0].id, "mem_x");
  });
});
