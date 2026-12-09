/**
 * Storage tests: bi-temporal correctness, commits, and rollback integrity.
 *
 * Rollback is the claim most likely to be quietly wrong, so it is tested by mutating state
 * and then asserting the database is EXACTLY what it was before -- not "looks right".
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

let dir: string;
let service: MemoryService;

function fresh() {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-test-"));
  service = new MemoryService({ dbPath: join(dir, "test.db") });
}

describe("bi-temporal storage", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores a fact with a valid_from and a null invalidated_at", () => {
    const result = service.upsert({ content: "the sky is blue", source: "USER_STATED" });

    assert.equal(result.node.invalidated_at, null);
    assert.ok(result.node.valid_from);
    assert.equal(result.node.source_authority, "USER_STATED");
    assert.equal(result.node.alpha, 1.0);
  });

  it("marks the source authority numerically for the decay formula", () => {
    const stated = service.upsert({ content: "a", source: "USER_STATED" });
    const inferred = service.upsert({ content: "b", source: "AI_INFERRED" });

    assert.equal(stated.node.alpha, 1.0);
    assert.equal(inferred.node.alpha, 0.6);
  });

  it("superseding keeps the old row with an end bound", () => {
    const old = service.upsert({ content: "the timeout is 30s" });
    const next = service.upsert({ content: "the timeout is 90s", replaces: [old.node.id] });

    const oldRow = service.store.getNode(old.node.id)!;

    // A correction must NOT overwrite: the old row survives so "what did we believe on
    // date X" stays answerable and staleness stays measurable.
    assert.ok(oldRow, "the superseded row must still exist");
    assert.notEqual(oldRow.invalidated_at, null);
    assert.equal(next.superseded.length, 1);
    assert.equal(next.superseded[0], old.node.id);
  });

  it("creates a REPLACED_BY edge from the superseded node", () => {
    const old = service.upsert({ content: "old value" });
    const next = service.upsert({ content: "new value", replaces: [old.node.id] });

    const edges = service.store.allEdges().filter(
      (e) => e.from_id === old.node.id && e.to_id === next.node.id
    );

    assert.equal(edges.length, 1);
    assert.equal(edges[0].kind, "REPLACED_BY");
    // The largest phi of the four kinds: it points at current truth, not at a similarity.
    assert.equal(edges[0].weight, 2.0);
  });

  it("does not re-invalidate an already invalidated node", () => {
    const first = service.upsert({ content: "v1" });
    const second = service.upsert({ content: "v2", replaces: [first.node.id] });
    const original = service.store.getNode(first.node.id)!;
    const firstInvalidatedAt = original.invalidated_at;

    // Superseding again must not move the invalidated_at forward: that would corrupt the
    // bi-temporal history.
    service.upsert({ content: "v3", replaces: [first.node.id, second.node.id] });

    const after = service.store.getNode(first.node.id)!;
    assert.equal(after.invalidated_at, firstInvalidatedAt);
  });

  it("preserves the full chain of four revisions", () => {
    const stages: string[] = [];
    let previous: string | null = null;

    for (let i = 0; i < 4; i++) {
      const result = service.upsert({
        content: `revision ${i}`,
        replaces: previous ? [previous] : [],
      });
      stages.push(result.node.id);
      previous = result.node.id;
    }

    // All four rows exist; only one is live.
    assert.equal(service.store.allNodes(true).length, 4);
    assert.equal(service.store.allNodes(false).length, 1);

    const live = service.store.allNodes(false)[0];
    assert.equal(live.id, stages[3]);
  });

  it("records causal edges of every kind", () => {
    const a = service.upsert({ content: "a" });
    const b = service.upsert({ content: "b" });

    for (const kind of ["CAUSED_BY", "SUPPORTS", "CONSTRAINED_BY"] as const) {
      const result = service.recordCausal(a.node.id, b.node.id, kind);
      assert.equal(result.created, true);
    }

    assert.equal(service.store.allEdges().length, 3);
  });

  it("does not duplicate an edge of the same kind", () => {
    const a = service.upsert({ content: "a" });
    const b = service.upsert({ content: "b" });

    service.recordCausal(a.node.id, b.node.id, "SUPPORTS");
    const second = service.recordCausal(a.node.id, b.node.id, "SUPPORTS");

    assert.equal(second.created, false);
    assert.equal(service.store.allEdges().length, 1);
  });

  it("rejects an edge to a node that does not exist", () => {
    const a = service.upsert({ content: "a" });
    assert.throws(() => service.recordCausal(a.node.id, "mem_999999", "SUPPORTS"));
  });

  it("requires content", () => {
    assert.throws(() => service.upsert({ content: "   " }));
  });
});

describe("commits and rollback", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("records a commit per mutation", () => {
    service.upsert({ content: "first" });
    service.upsert({ content: "second" });

    const log = service.log();
    assert.equal(log.length, 2);
    assert.ok(log[0].hash);
    assert.notEqual(log[0].hash, log[1].hash);
  });

  it("links each commit to its parent", () => {
    service.upsert({ content: "first" });
    service.upsert({ content: "second" });

    const log = service.log();
    // Newest first: log[0] is the second commit and its parent is the first.
    assert.equal(log[0].parent_id, log[1].id);
    assert.equal(log[1].parent_id, null);
  });

  it("rollback removes rows created after the target", () => {
    service.upsert({ content: "keep me" });
    const after = service.upsert({ content: "remove me" });

    const before = service.store.allNodes(true).length;
    service.rollback(after.commit.id);

    // Rolling back to the commit that CREATED the row undoes that creation.
    assert.equal(service.store.allNodes(true).length, before - 1);
  });

  it("rollback restores an invalidated node to live", () => {
    const old = service.upsert({ content: "the original" });
    const next = service.upsert({ content: "the replacement", replaces: [old.node.id] });

    assert.equal(service.store.getNode(old.node.id)!.invalidated_at !== null, true);

    service.rollback(next.commit.id);

    const restored = service.store.getNode(old.node.id)!;
    // The correction is undone completely: the old fact is current again.
    assert.equal(restored.invalidated_at, null);
  });

  it("rollback rebuilds the index so queries see the restored state", () => {
    const old = service.upsert({ content: "the events bucket stores records" });
    const next = service.upsert({
      content: "the audit stream stores records",
      replaces: [old.node.id],
    });

    service.rollback(next.commit.id);

    const trace = service.query("events bucket stores records");

    // After rollback the ORIGINAL fact is live again and must be retrievable; if the index
    // were stale this would return nothing.
    assert.equal(trace.ranked[0]?.node.id, old.node.id);
  });

  it("rollback marks the reverted commits in the log", () => {
    service.upsert({ content: "first" });
    const second = service.upsert({ content: "second" });

    service.rollback(second.commit.id);

    const log = service.log();
    // The history shows the reversion rather than pretending the commits never happened.
    assert.ok(log.some((entry) => entry.message.includes("[reverted]")));
  });

  it("rollback to a non-existent commit throws", () => {
    assert.throws(() => service.rollback(999999));
  });

  it("diff summarises what a commit changed", () => {
    const created = service.upsert({ content: "a new fact" });
    const diff = service.diff(created.commit.id);

    assert.ok(diff.commit);
    assert.equal(diff.changes.length, 1);
    assert.ok(diff.changes[0].summary.includes("a new fact"));
  });

  it("diff marks a superseded node as superseded", () => {
    const old = service.upsert({ content: "the old fact" });
    const next = service.upsert({ content: "the new fact", replaces: [old.node.id] });

    const diff = service.diff(next.commit.id);
    const summary = diff.changes.map((c) => c.summary).join("\n");

    assert.ok(summary.includes("superseded"), `expected a supersession change, got:\n${summary}`);
  });

  it("survives a close and reopen with data intact", () => {
    const created = service.upsert({ content: "persisted fact" });
    service.close();

    // A fresh service on the same file: the schema must already be there and the data
    // must be readable without any migration step.
    service = new MemoryService({ dbPath: join(dir, "test.db") });

    const found = service.store.getNode(created.node.id);
    assert.ok(found);
    assert.equal(found.content, "persisted fact");
  });
});

describe("reinforcement persistence", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("increments validation count in the database", () => {
    const a = service.upsert({ content: "alpha" });
    service.reinforceNodes([a.node.id]);

    const row = service.store.getNode(a.node.id)!;
    assert.equal(Number(row.validation_count), 1);
  });

  it("strengthens the edge between co-activated nodes", () => {
    const a = service.upsert({ content: "alpha" });
    const b = service.upsert({ content: "beta" });
    service.recordCausal(a.node.id, b.node.id, "SUPPORTS");

    const before = service.store.allEdges()[0];
    service.reinforceNodes([a.node.id, b.node.id]);
    const after = service.store.allEdges()[0];

    assert.ok(
      Number(after.weight) > Number(before.weight),
      `${after.weight} should exceed ${before.weight}`
    );
    assert.equal(Number(after.coactivation_count), 1);
  });

  it("rollback restores the previous validation count", () => {
    const a = service.upsert({ content: "alpha" });
    const result = service.reinforceNodes([a.node.id]);

    assert.equal(Number(service.store.getNode(a.node.id)!.validation_count), 1);

    service.rollback(result.commit.id);

    assert.equal(Number(service.store.getNode(a.node.id)!.validation_count), 0);
  });
});

describe("stats and reindex", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports live and invalidated counts separately", () => {
    const a = service.upsert({ content: "a" });
    service.upsert({ content: "b", replaces: [a.node.id] });

    const stats = service.stats();
    assert.equal(stats.nodes, 2);
    assert.equal(stats.live, 1);
    assert.equal(stats.invalidated, 1);
  });

  it("reindex rebuilds a queryable FTS table", () => {
    service.upsert({ content: "the observability pipeline is on fire" });

    const count = service.store.reindex();
    assert.equal(count, 1);

    const results = service.store.ftsSearch("observability");
    assert.equal(results.length, 1);
  });

  it("full-text search finds a match and ignores an absent term", () => {
    service.upsert({ content: "the observability pipeline is on fire" });

    assert.equal(service.store.ftsSearch("pipeline").length, 1);
    assert.equal(service.store.ftsSearch("nonexistentterm").length, 0);
  });

  it("full-text search does not throw on hostile input", () => {
    service.upsert({ content: "content" });

    // An unescaped FTS5 query would throw a syntax error into the retrieval path.
    assert.doesNotThrow(() => service.store.ftsSearch('"; DROP TABLE memory_nodes; --'));
    assert.doesNotThrow(() => service.store.ftsSearch("AND OR NOT"));
    assert.equal(service.store.ftsSearch("").length, 0);
  });
});

describe("bulk operations", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("bulkLoad writes many rows in one commit", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: `mem_${i}`,
      content: `fact number ${i}`,
    }));

    const written = service.bulkLoad(rows);
    assert.equal(written, 100);
    assert.equal(service.store.allNodes().length, 100);
    // One commit for the batch, not one per row: this is the difference between a 1.5s
    // seed and a 56s one over a few thousand rows.
    assert.equal(service.log().length, 1);
  });

  it("bulkLoad keeps rows queryable", () => {
    service.bulkLoad([{ id: "a", content: "the deployment window is tuesday" }]);
    const trace = service.query("deployment window");
    assert.equal(trace.ranked[0]?.node.id, "a");
  });

  it("bulkInvalidate stops rows ranking", () => {
    service.bulkLoad([
      { id: "old", content: "the events bucket stores records" },
      { id: "new", content: "the audit stream stores records" },
    ]);

    service.bulkLink([{ from: "old", to: "new", kind: "REPLACED_BY" }]);
    service.bulkInvalidate([{ id: "old", at: new Date().toISOString() }]);

    const trace = service.query("events bucket stores records likewise");
    assert.equal(
      trace.ranked.some((entry) => entry.node.id === "old"),
      false,
      "an invalidated node must never rank"
    );
  });

  it("bulkLink skips links to unknown nodes instead of throwing", () => {
    service.bulkLoad([{ id: "a", content: "alpha" }]);

    const created = service.bulkLink([
      { from: "a", to: "missing", kind: "SUPPORTS" },
      { from: "missing", to: "a", kind: "SUPPORTS" },
    ]);

    assert.equal(created, 0);
  });
});

describe("transaction and snapshot regressions", () => {
  beforeEach(fresh);
  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("undoes a failed replacement including the commit and FTS changes", () => {
    service.bulkLoad([{ id: "old", content: "original" }]);
    service.store.db.exec(`
      CREATE TRIGGER reject_edge BEFORE INSERT ON memory_edges
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END
    `);
    assert.throws(() => service.upsert({ id: "next", content: "replacement", replaces: ["old"] }), /injected failure/);
    assert.equal(service.store.getNode("next"), undefined);
    assert.equal(service.store.getNode("old")?.invalidated_at, null);
    assert.equal(service.store.ftsSearch("replacement").length, 0);
    assert.equal(service.log().length, 1);
  });

  it("restores nodes, edges and FTS after overlapping batch edits", () => {
    service.bulkLoad([{ id: "a", content: "original" }, { id: "b", content: "target" }]);
    service.bulkLink([{ from: "a", to: "b", kind: "SUPPORTS" }]);
    const before = service.store.allNodes();
    const edges = service.store.allEdges();
    service.bulkLoad([{ id: "a", content: "intermediate" }, { id: "a", content: "edited" }, { id: "c", content: "inserted" }]);
    const target = service.log()[0].id;
    assert.deepEqual(service.store.allEdges(), edges);
    service.bulkLink([{ from: "a", to: "c", kind: "CAUSED_BY" }]);
    service.bulkInvalidate([{ id: "b", at: new Date().toISOString() }]);
    assert.equal(service.rollback(target).undone, 3);
    assert.deepEqual(service.store.allNodes(), before);
    assert.deepEqual(service.store.allEdges(), edges);
    assert.equal(service.store.ftsSearch("edited").length, 0);
    assert.equal(service.store.ftsSearch("original")[0]?.id, "a");
    assert.deepEqual(service.rollback(target), { undone: 0, ops: 0 });
  });

  it("removes just the newly added replacement edge when both endpoints already exist", () => {
    service.bulkLoad([{ id: "a", content: "old" }, { id: "b", content: "original target" }]);
    const edit = service.upsert({ id: "b", content: "updated target", replaces: ["a"] });
    assert.equal(service.store.allEdges().length, 1);
    service.rollback(edit.commit.id);
    assert.equal(service.store.getNode("b")?.content, "original target");
    assert.equal(service.store.allEdges().length, 0);
  });

  it("refreshes graph and node data after commits from another connection", () => {
    const writer = new MemoryService({ dbPath: join(dir, "test.db") });
    try {
      assert.equal(service.query("旧的计费配置").ranked.length, 0);
      writer.upsert({ id: "old", content: "旧的计费配置" });
      assert.equal(service.query("计费配置").ranked[0]?.node.id, "old");
      assert.equal(service.store.ftsSearch("计费配置")[0]?.id, "old");
      const revision = writer.upsert({ id: "new", content: "采用审计流", replaces: ["old"] });
      assert.equal(service.query("计费配置").ranked[0]?.node.id, "new");
      writer.rollback(revision.commit.id);
      assert.equal(service.query("计费配置").ranked[0]?.node.id, "old");
    } finally {
      writer.close();
    }
  });

  it("rejects legacy rollback before touching any newer commit", () => {
    const commit = service.store.beginCommit("bulk load 1 memories");
    commit.record({
      seq: 0, op: "insert", target_kind: "node", target_id: "bulk:1",
      before_json: null, after_json: null,
    });
    service.store.db.prepare("UPDATE memory_commits SET rollback_format = 1 WHERE id = ?").run(commit.commitId);
    const later = service.upsert({ content: "must survive" });
    assert.throws(() => service.rollback(commit.commitId), /incomplete legacy operation history/);
    assert.equal(service.store.getNode(later.node.id)?.content, "must survive");
  });

  it("encodes only new content after a concurrent edit and reuses the cached text after rollback", async () => {
    const calls: string[][] = [];
    service.upsert({ id: "item", content: "first version" });
    await service.useEmbedder({
      model: "test",
      dimensions: 2,
      isNeural: false,
      async embed(texts) {
        calls.push([...texts]);
        return texts.map(() => new Float32Array([1, 0]));
      },
    });
    const writer = new MemoryService({ dbPath: join(dir, "test.db") });
    try {
      const edit = writer.upsert({ id: "item", content: "second version" });
      await service.queryAsync("version");
      writer.rollback(edit.commit.id);
      await service.queryAsync("version");
      assert.deepEqual(calls, [["first version"], ["second version"], ["version"], ["version"]]);
    } finally {
      writer.close();
    }
  });
});
