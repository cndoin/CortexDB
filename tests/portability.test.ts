/**
 * Portable export and import (module 18).
 *
 * WHAT A PORTABILITY TEST HAS TO PROVE. Not that a file was written -- that is the easy half. The claim worth
 * testing is FIDELITY: after a round trip, the imported store answers the same questions the original did,
 * including the historical ones and the ones phrased in retired vocabulary. An export that carries `content` and
 * nothing else imports cleanly and destroys every answer that depended on time or on a redirect.
 *
 * So most of these tests are round trips measured by the ANSWERS, not by field equality. Field equality would pass
 * on a broken import that reconstructed the same rows while dropping what the ranking reads.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  buildExport,
  parseExport,
  parseJsonl,
  planImport,
  toJsonlLines,
} from "../src/storage/portability.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;
let source: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-port-"));
  source = new MemoryService({ dbPath: join(dir, "source.db") });
  source.refresh(NOW);
});

afterEach(() => {
  source.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A store with history, a redirect chain, and a guardrail -- the three things an export must not lose. */
function seedRich(): { oldId: string; newId: string; ruleId: string } {
  const old = source.upsert({
    id: "mem_region_tokyo",
    content: "the primary region is Tokyo",
    topic: "infra",
    valid_from: "2024-01-01T00:00:00.000Z",
  });
  const next = source.upsert({
    id: "mem_region_osaka",
    content: "the primary region is Osaka",
    replaces: [old.node.id],
    topic: "infra",
  });
  const rule = source.upsert({
    id: "mem_rule_backup",
    content: "never drop a table without a verified backup",
    is_guardrail: true,
    source: "USER_STATED",
  });
  return { oldId: old.node.id, newId: next.node.id, ruleId: rule.node.id };
}

/** A fresh store in the same temp directory. */
function freshTarget(name = "target.db"): MemoryService {
  const service = new MemoryService({ dbPath: join(dir, name) });
  service.refresh(NOW);
  return service;
}

describe("the export carries what makes the answers reproducible", () => {
  it("includes both clocks on every fact", () => {
    // One clock is not enough to reproduce `asOf`. A file with only `recorded_at` cannot answer "what was true in
    // 2024", and a file with only `valid_from` cannot answer "what did we believe last week".
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const tokyo = document.nodes.find((node) => node.id === "mem_region_tokyo")!;

    assert.equal(tokyo.valid_from, "2024-01-01T00:00:00.000Z");
    assert.ok(tokyo.recorded_at.length > 0, "recorded_at must be present");
    assert.equal(typeof tokyo.invalidated_at, "string", "the transaction clock must record that it was retired");
  });

  it("includes edges with their stored weight, not just their kind", () => {
    // Hebbian reinforcement raises a weight above `EDGE_PHI[kind]`. An export that carried only the kind would
    // import a graph where every pathway is back to base strength -- losing exactly what makes a well-worn route
    // rank higher, and doing it invisibly.
    const { oldId, newId } = seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const redirect = document.edges.find((edge) => edge.from === oldId && edge.to === newId);

    assert.ok(redirect, "the REPLACED_BY edge must be exported");
    assert.equal(redirect.kind, "REPLACED_BY");
    assert.ok(redirect.weight > 0, "the stored weight must be present");
  });

  it("writes a format tag and a version", () => {
    // Without these an importer cannot refuse a file it would misread. Guessing at the shape of a newer export
    // produces a store that is subtly wrong rather than a clear failure.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    assert.equal(document.format, EXPORT_FORMAT);
    assert.equal(document.version, EXPORT_VERSION);
    assert.equal(document.exported_at, new Date(NOW).toISOString());
  });

  it("declares counts that match its own arrays", () => {
    // The counts are what a reader trusts before loading a large file. A count that disagrees with the array makes
    // every progress indicator wrong, and it is cheap to assert.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    assert.equal(document.counts.nodes, document.nodes.length);
    assert.equal(document.counts.edges, document.edges.length);
  });
});

describe("a round trip preserves the answers, not just the rows", () => {
  it("returns the same top fact for an ordinary query", () => {
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget();
    try {
      target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });

      const before = source.routeQuery("the primary region", { topK: 5, now: NOW });
      const after = target.routeQuery("the primary region", { topK: 5, now: NOW });
      assert.equal(
        after.trace.ranked[0]?.node.id,
        before.trace.ranked[0]?.node.id,
        "an import must answer the same question the same way",
      );
    } finally {
      target.close();
    }
  });

  it("still walks the redirect chain after the round trip", () => {
    // THE TEST THAT MATTERS MOST. A question in retired vocabulary is answered only because of the REPLACED_BY
    // edge. An export that dropped edges, or an import that dropped the weight, produces a store that imports
    // cleanly and then cannot answer half the questions the original could -- and the failure is silent, because
    // an empty ranking looks like "nothing matched".
    const { oldId, newId } = seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget();
    try {
      target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });

      assert.ok(target.store.getNode(oldId), "the superseded fact must survive the round trip");
      assert.ok(target.store.getNode(newId));

      // Forcing the graph path asks "can the chain be walked", which is the property the edge carries.
      const walked = target.routeQuery("Tokyo", { topK: 5, now: NOW, router: { force: "graph" } });
      assert.ok(
        walked.trace.ranked.some((entry) => entry.node.id === newId),
        `the redirect must still reach the live fact; got: ${walked.trace.ranked.map((r) => r.node.id).join(",") || "nothing"}`,
      );
    } finally {
      target.close();
    }
  });

  it("preserves history across the round trip", () => {
    // `history` reads the version chain. If the import collapsed it, a user asking "what was it before" would get
    // nothing -- which is the precise capability the whole bi-temporal design exists for.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget();
    try {
      target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });
      const history = target.history("mem_region_tokyo", { now: NOW });
      assert.ok(Array.isArray(history.versions));
      assert.ok(history.versions.length >= 1, "the imported fact must have a version");
    } finally {
      target.close();
    }
  });

  it("keeps a guardrail a guardrail", () => {
    // `is_guardrail` is a BOOLEAN in the domain type and an INTEGER in the column. An import that passed the
    // boolean straight to SQLite throws; one that passed 0 always would silently demote every rule, and the
    // consequence -- a safety rule that no longer reaches the constraints block -- is invisible until it matters.
    const { ruleId } = seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget();
    try {
      target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });
      assert.equal(Number(target.store.getNode(ruleId)!.is_guardrail), 1, "the guardrail flag must survive as 1");

      // And the behavioural consequence, not only the column.
      const compiled = target.compileForResponse("what should I do", { maxTokens: 900, now: NOW });
      const constraints = compiled.blocks
        .filter((block) => block.kind === "CRITICAL_CONSTRAINTS")
        .flatMap((block) => block.items.map((item) => item.content));
      assert.ok(
        constraints.some((content) => content.includes("verified backup")),
        "an imported guardrail must still reach the constraints block",
      );
    } finally {
      target.close();
    }
  });
});

describe("JSONL round trip", () => {
  it("reproduces the same document", () => {
    // JSONL exists so a large export can be streamed. It must not accept or produce anything the JSON path would
    // not, so both go through the same validation.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const lines = toJsonlLines(document);
    const parsed = parseJsonl(lines.join("\n"));

    assert.equal(parsed.nodes.length, document.nodes.length);
    assert.equal(parsed.edges.length, document.edges.length);
    assert.equal(parsed.format, EXPORT_FORMAT);
  });

  it("starts with a header line", () => {
    // A JSONL file of bare objects is not a CortexDB export. Requiring the header is what stops an arbitrary
    // newline-delimited file from importing as a memory store with invented defaults.
    seedRich();
    const lines = toJsonlLines(source.exportStore({ issuedAt: NOW }));
    const header = JSON.parse(lines[0]) as Record<string, unknown>;
    assert.equal(header.format, EXPORT_FORMAT);
    assert.equal(header.version, EXPORT_VERSION);
  });

  it("refuses a file with no header", () => {
    assert.throws(() => parseJsonl(""), /empty import/);
    assert.throws(() => parseJsonl("\n\n"), /empty import/);
  });

  it("names the failing line when one is malformed", () => {
    // A line number that points at the record index rather than the file line costs more time than no error at
    // all, because the reader counts to the wrong place.
    seedRich();
    const lines = toJsonlLines(source.exportStore({ issuedAt: NOW }));
    lines.splice(2, 0, "{not json");
    assert.throws(() => parseJsonl(lines.join("\n")), /line 3 is not valid JSON/);
  });

  it("refuses an unknown record type", () => {
    seedRich();
    const lines = toJsonlLines(source.exportStore({ issuedAt: NOW }));
    lines.push(JSON.stringify({ type: "setting", key: "x" }));
    assert.throws(() => parseJsonl(lines.join("\n")), /expected "node" or "edge"/);
  });
});

describe("import refuses what it cannot read", () => {
  it("refuses a document that is not a CortexDB export", () => {
    assert.throws(() => parseExport({ some: "object" }), /not a CortexDB export/);
    assert.throws(() => parseExport([]), /expects a JSON object/);
    assert.throws(() => parseExport(null), /expects a JSON object/);
  });

  it("refuses a version it does not know", () => {
    // Forward compatibility is not attempted. A newer file may have fields with semantics this build would
    // misread, and the guess would be silent.
    const document = buildExport([], [], { exportedAt: "2026-01-01T00:00:00.000Z", generator: "test" });
    assert.throws(
      () => parseExport({ ...document, version: EXPORT_VERSION + 1 }),
      /is not readable by this build/,
    );
  });

  it("refuses a fact with no content", () => {
    // Content is the one field with no sensible default. A fact without text occupies an id and answers nothing.
    const document = buildExport([], [], { exportedAt: "2026-01-01T00:00:00.000Z", generator: "test" });
    assert.throws(
      () => parseExport({ ...document, nodes: [{ id: "mem_x", valid_from: "2026-01-01T00:00:00.000Z" }] }),
      /has no content string/,
    );
  });

  it("refuses a fact with no valid_from", () => {
    // Defaulting it to "now" would silently rewrite the history being imported, which is worse than refusing.
    const document = buildExport([], [], { exportedAt: "2026-01-01T00:00:00.000Z", generator: "test" });
    assert.throws(
      () => parseExport({ ...document, nodes: [{ id: "mem_x", content: "a fact" }] }),
      /has no valid_from/,
    );
  });

  it("refuses a dangling edge rather than dropping it", () => {
    // Dropping a dangling edge imports a store with a broken redirect chain, and the break is invisible until a
    // question in old vocabulary returns nothing.
    const document = buildExport([], [], { exportedAt: "2026-01-01T00:00:00.000Z", generator: "test" });
    assert.throws(
      () => parseExport({ ...document, edges: [{ from: "mem_a", to: "mem_b", kind: "SUPPORTS" }] }),
      /which is not in this export's nodes/,
    );
  });

  it("refuses duplicate node ids", () => {
    const document = buildExport([], [], { exportedAt: "2026-01-01T00:00:00.000Z", generator: "test" });
    const node = { id: "mem_x", content: "a", valid_from: "2026-01-01T00:00:00.000Z" };
    assert.throws(() => parseExport({ ...document, nodes: [node, node] }), /duplicate node id/);
  });
});

describe("importing into a store that already has data", () => {
  it("skips colliding ids by default, because a merge must not overwrite live facts", () => {
    // The safer default. An import into a populated store is usually a merge, and replacing a live fact with a
    // stale copy of itself is the failure a merge must not have.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget("merge.db");
    try {
      target.upsert({ id: "mem_local", content: "a fact that exists only here" });
      target.upsert({ id: "mem_region_osaka", content: "a locally corrected value" });

      const report = target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });

      assert.ok(report.inserted >= 1, "non-colliding facts must be inserted");
      assert.ok(report.skipped >= 1, "the colliding id must be skipped");
      assert.equal(
        String(target.store.getNode("mem_region_osaka")!.content),
        "a locally corrected value",
        "a skipped collision must leave the local value intact",
      );
    } finally {
      target.close();
    }
  });

  it("replaces colliding ids when asked", () => {
    // The other mode, for restoring into a store whose contents are known-bad. Asserted as a control: a default of
    // `skip` implemented as `always skip` would pass the test above.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget("replace.db");
    try {
      target.upsert({ id: "mem_region_osaka", content: "a stale local value" });
      target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { onCollision: "replace", now: NOW });

      assert.equal(
        String(target.store.getNode("mem_region_osaka")!.content),
        "the primary region is Osaka",
        "replace mode must overwrite the local value",
      );
    } finally {
      target.close();
    }
  });

  it("is idempotent: importing the same document twice changes nothing the second time", () => {
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const target = freshTarget("twice.db");
    try {
      const first = target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });
      const second = target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });

      assert.equal(second.inserted, 0, "a second import must insert nothing");
      assert.equal(second.skipped, first.inserted);
      assert.equal(
        target.allNodesAsNodes().length,
        first.inserted,
        "a re-import must not duplicate rows",
      );
    } finally {
      target.close();
    }
  });
});

describe("planImport reports collisions before anything is written", () => {
  it("counts what would be inserted", () => {
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const plan = planImport(document, new Set());
    assert.equal(plan.toInsert, document.nodes.length);
    assert.deepEqual(plan.collisions, []);
  });

  it("lists every colliding id rather than only failing on the first", () => {
    // A report that stopped at the first collision would make a caller run the import repeatedly to discover the
    // full set -- and each run would have already written something.
    seedRich();
    const document = source.exportStore({ issuedAt: NOW });
    const existing = new Set(source.allNodesAsNodes().map((node) => String(node.id)));
    const plan = planImport(document, existing);

    assert.equal(plan.toInsert, 0);
    assert.equal(plan.collisions.length, document.nodes.length);
  });
});

describe("an empty store exports and imports cleanly", () => {
  it("round-trips zero facts", () => {
    // The degenerate case. An exporter that threw on an empty store, or an importer that required at least one
    // node, would make "back up before I start" impossible.
    const document = source.exportStore({ issuedAt: NOW });
    assert.equal(document.nodes.length, 0);
    assert.equal(document.edges.length, 0);

    const target = freshTarget("empty.db");
    try {
      const report = target.importStore(parseExport(JSON.parse(JSON.stringify(document))), { now: NOW });
      assert.equal(report.inserted, 0);
      assert.equal(target.allNodesAsNodes().length, 0);
      // And the target must still be usable.
      target.upsert({ id: "mem_after", content: "a fact written after an empty import" });
      assert.ok(target.store.getNode("mem_after"));
    } finally {
      target.close();
    }
  });
});
