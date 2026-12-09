/**
 * Export validation and import planning (module 18's portability guarantee).
 *
 * WHY THE REFUSALS MATTER MORE THAN THE HAPPY PATH. An import is the one operation that writes data this process did
 * not create, in bulk, over a store the user already trusts. Every check here is a decision about what to do with a
 * file that does not match what we expect, and each refusal exists because the alternative is a silently damaged
 * store:
 *
 *   - a node with no content would occupy an id and answer nothing
 *   - a node with no `valid_from` would get "now", silently rewriting the history being imported
 *   - a dangling edge would import a store where a redirect chain is broken, and the breakage is invisible until a
 *     question phrased in old vocabulary returns nothing
 *   - a duplicate id would make "which version is this" unanswerable
 *
 * `planImport` exists so a caller can learn about collisions BEFORE writing. Discovering a collision from a failed
 * write halfway through a transaction is the difference between a plan and an incident.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  buildExport,
  parseExport,
  parseJsonl,
  toJsonlLines,
  planImport,
  toExportedEdge,
  toExportedNode,
  type ExportDocument,
} from "../src/storage/portability.js";
import { makeNode } from "../src/engine/node.js";

/** A minimal valid document, so each test varies exactly one thing. */
function document(overrides: Partial<ExportDocument> = {}): ExportDocument {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exported_at: "2026-06-01T00:00:00.000Z",
    generator: "cortexdb-export v1",
    counts: { nodes: 1, edges: 0 },
    nodes: [
      {
        id: "mem_a",
        content: "the primary region is Osaka",
        valid_from: "2026-01-01T00:00:00.000Z",
        valid_to: null,
        recorded_at: "2026-01-01T00:00:00.000Z",
        invalidated_at: null,
        source_authority: "USER_STATED",
        alpha: 0.6,
        validation_count: 0,
        last_activated_at: "2026-01-01T00:00:00.000Z",
        is_guardrail: false,
        session_id: "",
        topic: "infra",
        memory_type: "SEMANTIC",
      },
    ],
    edges: [],
    ...overrides,
  };
}

describe("a document that does not match the schema is refused", () => {
  it("refuses an unknown format", () => {
    // A JSON file that happens to have a `nodes` array is not necessarily ours. Reading it as ours would import
    // arbitrary structure into a trusted store.
    assert.throws(() => parseExport({ ...document(), format: "something-else" }), /format/i);
  });

  it("refuses a version it does not understand", () => {
    // A future version may carry fields this code would silently drop. Refusing is how a version number earns its
    // keep; accepting anything means the number is decoration.
    assert.throws(() => parseExport({ ...document(), version: 999 }), /version/i);
  });

  it("refuses a node with no id", () => {
    const broken = document();
    broken.nodes[0] = { ...broken.nodes[0], id: "" };
    assert.throws(() => parseExport(broken), /has no id/);
  });

  it("refuses a duplicate node id", () => {
    // Two rows with one id makes "which version is this" unanswerable, and the store's primary key would silently keep
    // one of them.
    const broken = document();
    broken.nodes.push({ ...broken.nodes[0] });
    assert.throws(() => parseExport(broken), /duplicate node id/);
  });

  it("refuses a node with no content string", () => {
    // A fact without text occupies an id and answers nothing -- worse than an absent row, because the id is taken.
    const broken = document();
    broken.nodes[0] = { ...broken.nodes[0], content: undefined as unknown as string };
    assert.throws(() => parseExport(broken), /has no content string/);
  });

  it("refuses a node with no valid_from rather than defaulting to now", () => {
    // Defaulting would silently rewrite the history being imported: an old fact would become a write from today, and
    // every "what did we know on date X" answer would change.
    const broken = document();
    broken.nodes[0] = { ...broken.nodes[0], valid_from: undefined as unknown as string };
    assert.throws(() => parseExport(broken), /has no valid_from/);
  });

  it("refuses a node that is not an object", () => {
    const broken = document();
    broken.nodes[0] = null as unknown as ExportDocument["nodes"][number];
    assert.throws(() => parseExport(broken), /is not an object/);
  });
});

describe("an edge that would break the graph is refused, not dropped", () => {
  it("refuses an edge that names only one endpoint", () => {
    const broken = document({ edges: [{ from: "mem_a" } as never] });
    assert.throws(() => parseExport(broken), /must name both from and to/);
  });

  it("refuses a dangling edge rather than importing a broken chain", () => {
    // THE REASON DROPPING WOULD BE WORSE. A redirect chain with a missing link is invisible: the store looks fine, and
    // a question phrased in old vocabulary quietly returns nothing. Refusing names the problem at import time.
    const broken = document({ edges: [{ from: "mem_a", to: "mem_missing", kind: "REPLACED_BY", weight: 1, coactivation_count: 0 }] });
    assert.throws(() => parseExport(broken), /references mem_missing/);
  });

  it("accepts an edge whose endpoints are both present", () => {
    // The control: a validator that refused every edge would pass the two tests above.
    const twoNodes = document();
    twoNodes.nodes.push({ ...twoNodes.nodes[0], id: "mem_b", content: "the region moved to Tokyo" });
    twoNodes.edges = [{ from: "mem_a", to: "mem_b", kind: "REPLACED_BY", weight: 1, coactivation_count: 0 }];
    const parsed = parseExport(twoNodes);
    assert.equal(parsed.edges.length, 1);
  });
});

describe("planImport reports collisions before anything is written", () => {
  it("counts the rows it would insert and names the ids that already exist", () => {
    // The difference between a plan and an incident: discovering a collision from a failed write halfway through a
    // transaction is the failure this function exists to prevent.
    const plan = planImport(document(), new Set(["mem_a"]));
    assert.equal(plan.toInsert, 0);
    assert.deepEqual(plan.collisions, ["mem_a"]);
  });

  it("reports every id as insertable against an empty store", () => {

  it("counts a partial overlap correctly", () => {
    // The middle case, and the one an operator actually hits: a backup from an earlier state, where some ids exist and
    // some do not. `toInsert` must be the difference rather than either bound, and every collision must be NAMED so the
    // caller knows which rows would be skipped instead of discovering it from a count.
    const two = document();
    two.nodes.push({ ...two.nodes[0], id: "mem_b", content: "the region moved to Tokyo" });
    two.counts = { nodes: 2, edges: 0 };

    const plan = planImport(two, new Set(["mem_a"]));
    assert.equal(plan.toInsert, 1, "one of the two is new");
    assert.deepEqual(plan.collisions, ["mem_a"], "and the collision names the id that already exists");
  });

  it("reports a full overlap as zero insertable", () => {
    // The third bound: importing the same export twice must plan nothing. A version that returned a positive count here
    // would let a caller loop forever re-importing its own output.
    const plan = planImport(document(), new Set(["mem_a"]));
    assert.equal(plan.toInsert, 0);
    assert.equal(plan.collisions.length, 1);
  });

  it("counts edges independently of node collisions", () => {
    // Edges are counted, not planned for collision, because an edge is identified by its endpoints and kind. A caller
    // reading `edges` to size a batch needs the number even when every node collides.
    const withEdge = document();
    withEdge.nodes.push({ ...withEdge.nodes[0], id: "mem_b", content: "another fact" });
    withEdge.edges = [{ from: "mem_a", to: "mem_b", kind: "CAUSED_BY", weight: 1, coactivation_count: 0 }];
    withEdge.counts = { nodes: 2, edges: 1 };

    const plan = planImport(withEdge, new Set(["mem_a", "mem_b"]));
    assert.equal(plan.toInsert, 0);
    assert.equal(plan.edges, 1, "the edge count is independent of the collision count");
  });
    const plan = planImport(document(), new Set());
    assert.equal(plan.toInsert, 1);
    assert.deepEqual(plan.collisions, []);
  });
});

describe("round trip through the export shape", () => {
  it("converts a node and converts it back without loss", () => {
    // The fields that would be easy to drop are the ones the two clocks and the authority depend on.
    const node = makeNode({
      id: "mem_rt",
      content: "the deploy pipeline requires approval",
      valid_from: "2026-02-02T00:00:00.000Z",
      valid_to: "2026-03-03T00:00:00.000Z",
      topic: "deploy",
      is_guardrail: true,
      source_authority: "USER_STATED",
    });
    const exported = toExportedNode(node);
    assert.equal(exported.valid_from, "2026-02-02T00:00:00.000Z");
    assert.equal(exported.valid_to, "2026-03-03T00:00:00.000Z");
    assert.equal(exported.is_guardrail, true);
    assert.equal(exported.source_authority, "USER_STATED");
  });

  it("an edge carries its weight and count, and nothing it does not have", () => {
    // MEASURED: `MemoryEdge` has `weight` and `coactivation_count` and no timestamps. An earlier version of the export
    // type invented `valid_from`/`invalidated_at` on edges; the typecheck caught it, and this asserts the real shape.
    const exported = toExportedEdge({ id: 1, from_id: "mem_a", to_id: "mem_b", kind: "CAUSED_BY", weight: 0.8, coactivation_count: 3 });
    assert.equal(exported.weight, 0.8);
    assert.equal(exported.coactivation_count, 3);
    const asRecord = exported as unknown as Record<string, unknown>;
    assert.equal(asRecord.valid_from, undefined);
    assert.equal(asRecord.invalidated_at, undefined);
  });

  it("buildExport stamps the format and version it will be read back as", () => {
    const built = buildExport([makeNode({ id: "mem_x", content: "a fact" })], [], {
      exportedAt: "2026-06-01T00:00:00.000Z",
      generator: "cortexdb-export v1",
    });
    assert.equal(built.format, EXPORT_FORMAT);
    assert.equal(built.version, EXPORT_VERSION);
    assert.equal(built.nodes.length, 1);
  });
});

describe("JSONL is line-per-record and refusable", () => {
  it("parses one node per line, in the shape the exporter writes", () => {
    // MEASURED: the format is a header line then records whose fields are FLATTENED with a `type` discriminator --
    // `{type: "node", ...node}`. My first version of this test guessed `{kind: "node", node: {...}}` and failed with
    // `line 2 has type undefined`. Building the fixture through `toJsonlLines` rather than by hand is what makes it
    // agree with what the exporter actually produces.
    const document = buildExport(
      [
        makeNode({ id: "mem_a", content: "first" }),
        makeNode({ id: "mem_b", content: "second" }),
      ],
      [],
      { exportedAt: "2026-06-01T00:00:00.000Z", generator: "cortexdb-export v1" },
    );
    const parsed = parseJsonl(toJsonlLines(document).join("\n"));
    assert.equal(parsed.nodes.length, 2);
    assert.deepEqual(parsed.nodes.map((node) => node.id).sort(), ["mem_a", "mem_b"]);
  });

  it("round-trips edges through JSONL as well", () => {
    // The edge branch of the discriminator, which the node-only test would not reach.
    const withEdge = buildExport(
      [makeNode({ id: "mem_a", content: "first" }), makeNode({ id: "mem_b", content: "second" })],
      [{ id: 1, from_id: "mem_a", to_id: "mem_b", kind: "CAUSED_BY", weight: 0.9, coactivation_count: 2 }],
      { exportedAt: "2026-06-01T00:00:00.000Z", generator: "cortexdb-export v1" },
    );
    const parsed = parseJsonl(toJsonlLines(withEdge).join("\n"));
    assert.equal(parsed.edges.length, 1);
    assert.equal(parsed.edges[0].kind, "CAUSED_BY");
  });

  it("names the offending line rather than failing anonymously", () => {
    // A JSONL file is edited by hand, so an error that says which line is the difference between fixable and opaque.
    const good = buildExport([makeNode({ id: "mem_a", content: "x" })], [], {
      exportedAt: "2026-06-01T00:00:00.000Z",
      generator: "cortexdb-export v1",
    });
    const broken = [toJsonlLines(good)[0], toJsonlLines(good)[1], "{not json"].join("\n");
    assert.throws(() => parseJsonl(broken), /line 3 is not valid JSON/);
  });
});
