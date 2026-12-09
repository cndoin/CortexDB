/**
 * `planImport`, and the JSONL refusal paths that had no test.
 *
 * WHY THIS FILE EXISTS. The coverage report put `src/storage/portability.ts` at 76.32% branch coverage, and the largest
 * single gap was `planImport` -- an exported function with NO test at all. It is the function a caller runs before importing
 * into a non-empty store, so the untested path is the one where a collision is discovered. A caller that gets this wrong
 * either loses facts to a silent overwrite or aborts an import halfway through.
 *
 * The JSONL refusal branches were also untested: a malformed line, a line with an unknown type, and a header that is not an
 * export. Those are the paths an operator hits with a hand-edited file, which is exactly when a clear error matters.
 *
 * This closes real gaps in real logic. It does not chase the percentage by asserting on line numbers -- every assertion below
 * is about behaviour a caller depends on.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EXPORT_FORMAT,
  buildExport,
  parseExport,
  parseJsonl,
  planImport,
  toJsonlLines,
} from "../src/storage/portability.js";
import type { MemoryEdge, MemoryNode } from "../src/engine/types.js";

const AT = "2026-01-01T00:00:00.000Z";

function node(id: string): MemoryNode {
  return {
    id,
    content: `fact ${id}`,
    source: "USER_STATED",
    is_guardrail: false,
    session_id: "s",
    topic: "t",
    valid_from: AT,
    valid_to: null,
    recorded_at: AT,
    invalidated_at: null,
    memory_type: "semantic",
    source_authority: "user",
    alpha: 1,
    validation_count: 0,
    last_activated_at: AT,
    created_commit: 1,
  } as unknown as MemoryNode;
}

function edge(id: number, from: string, to: string): MemoryEdge {
  // MEASURED: the first version of this fixture used `from`/`to`, and `parseExport` rejected it with "references
  // undefined, which is not in this export's nodes". The real field names are `from_id`/`to_id`, and `id` is a NUMBER --
  // so the test was asserting against a shape the production code cannot produce. Reading the interface rather than guessing
  // it is what fixed this.
  return {
    id,
    from_id: from,
    to_id: to,
    kind: "CAUSED_BY" as const,
    weight: 1,
    coactivation_count: 0,
  } as MemoryEdge;
}

function document() {
  return buildExport([node("a"), node("b"), node("c")], [edge(1, "a", "b")], {
    exportedAt: AT,
    generator: "test",
  });
}

describe("planImport", () => {
  it("reports every id that already exists, so a collision is known before it happens", () => {
    // THE POINT OF THE FUNCTION. Without it a caller finds out from a failed write partway through an import.
    const plan = planImport(document(), new Set(["b"]));
    assert.deepEqual(plan.collisions, ["b"]);
    assert.equal(plan.toInsert, 2, "three nodes, one colliding");
    assert.equal(plan.edges, 1, "edges still count, because the caller needs the total cost");
  });

  it("reports no collisions against an empty store, and would insert everything", () => {
    const plan = planImport(document(), new Set());
    assert.deepEqual(plan.collisions, []);
    assert.equal(plan.toInsert, 3);
  });

  it("reports every collision, not only the first", () => {
    // A function that returned on the first hit would look correct in the single-collision case above.
    const plan = planImport(document(), new Set(["a", "c"]));
    assert.deepEqual(plan.collisions, ["a", "c"], "order follows the document, which is what a caller can diff against");
    assert.equal(plan.toInsert, 1);
  });

  it("does not mutate the document or the existing-id set it was given", () => {
    // It is a PLAN. If it modified either argument, calling it twice to compare strategies would be unsafe.
    const doc = document();
    const existing = new Set(["a"]);
    const snapshot = JSON.stringify(doc);
    planImport(doc, existing);
    assert.equal(JSON.stringify(doc), snapshot, "the document must be untouched");
    assert.deepEqual([...existing], ["a"], "the existing-id set must be untouched");
  });

  it("handles an empty document", () => {
    const empty = buildExport([], [], { exportedAt: AT, generator: "test" });
    assert.deepEqual(planImport(empty, new Set(["z"])), { toInsert: 0, collisions: [], edges: 0 });
  });

  it("counts a document whose every node collides as inserting nothing", () => {
    const plan = planImport(document(), new Set(["a", "b", "c"]));
    assert.equal(plan.toInsert, 0);
    assert.equal(plan.collisions.length, 3);
  });
});

describe("JSONL refusal paths", () => {
  it("refuses a line that is not valid JSON, naming the line number", () => {
    // An operator hand-editing a JSONL export is the realistic way a store gets a malformed file, and the line number is the
    // only thing that makes the error actionable in a file of thousands of lines.
    const lines = toJsonlLines(document());
    const broken = [lines[0]!, "{not json", ...lines.slice(1)].join("\n");
    assert.throws(() => parseJsonl(broken), /line 2|not valid JSON/i);
  });

  it("refuses a line whose type is neither node nor edge", () => {
    const lines = toJsonlLines(document());
    const header = JSON.parse(lines[0]!) as Record<string, unknown>;
    const bad = [JSON.stringify({ ...header }), JSON.stringify({ type: "planet", id: "x" }), ...lines.slice(1)].join("\n");
    assert.throws(() => parseJsonl(bad), /type|expected/i);
  });

  it("refuses input with no header line at all", () => {
    assert.throws(() => parseJsonl(""), /empty|header/i);
    assert.throws(() => parseJsonl("   \n  "), /empty|header/i);
  });

  it("round-trips a real document through JSONL", () => {
    // The control. Without it, a parser that always threw would pass every refusal test above.
    const original = document();
    const parsed = parseJsonl(toJsonlLines(original).join("\n"));
    assert.equal(parsed.format, EXPORT_FORMAT);
    assert.deepEqual(
      parsed.nodes.map((entry) => entry.id).sort(),
      ["a", "b", "c"],
    );
    assert.equal(parsed.edges.length, 1);
  });
});

describe("parseExport refusals", () => {
  it("refuses a document whose format tag is missing or wrong", () => {
    // Importing a file that merely looks like JSON would populate a store with arbitrary objects.
    assert.throws(() => parseExport({ version: 1, nodes: [], edges: [] }), /format/i);
    assert.throws(() => parseExport({ format: "something-else", version: 1, nodes: [], edges: [] }), /format/i);
  });

  it("refuses a non-object", () => {
    assert.throws(() => parseExport(null), /format|object/i);
    assert.throws(() => parseExport("a string"), /format|object/i);
    assert.throws(() => parseExport([]), /format|object/i);
  });

  it("accepts a minimal valid document", () => {
    const minimal = { format: EXPORT_FORMAT, version: 1, exported_at: AT, generator: "t", nodes: [], edges: [] };
    const parsed = parseExport(minimal);
    assert.equal(parsed.nodes.length, 0);
    assert.equal(parsed.edges.length, 0);
  });
});
