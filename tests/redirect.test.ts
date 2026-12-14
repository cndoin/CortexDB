/**
 * Temporal Redirect Index tests (module 04).
 *
 * The chain lengths here are deliberate: 100 and 1,000 hops are the sizes at which a linear walk
 * stops being free, and the point of the index is that the SECOND resolution of the same chain
 * costs the same as the first. A test with a 3-node chain would pass on the naive implementation
 * too, so it would not test the thing the module exists for.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-redirect-"));
  service = new MemoryService({ dbPath: join(dir, "r.db") });
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

const base = Date.parse("2026-01-01T00:00:00Z");
const at = (hours: number) => new Date(base + hours * 3_600_000).toISOString();

/** Build a chain with real supersession writes, so the edges and the index both exist. */
function chain(length: number, topic = "chain"): string[] {
  const ids: string[] = [];
  for (let i = 0; i < length; i++) {
    const id = `${topic}_${String(i).padStart(3, "0")}`;
    service.upsert({
      id,
      content: `stage ${i} of the ${topic} procedure applies.`,
      topic,
      valid_from: at(i),
      // Stage 0 has nothing to replace; every later stage replaces the one before it.
      replaces: i === 0 ? [] : [ids[i - 1]],
    });
    ids.push(id);
  }
  return ids;
}

describe("redirect resolution", () => {
  it("resolves a 100-step chain to its live head", () => {
    const ids = chain(100);
    const path = service.redirects.resolve(ids[0]);
    assert.equal(path.resolved, ids[99]);
    assert.equal(path.hops, 99);
    assert.equal(path.nodes.length, 100);
  });

  it("resolves a 1,000-step chain without a stack or a hang", () => {
    const ids = chain(1000);
    const path = service.redirects.resolve(ids[0]);
    assert.equal(path.resolved, ids[999]);
    assert.equal(path.hops, 999);
  });

  it("answers the second resolution of the same chain from the cache", () => {
    const ids = chain(1000);
    const report = service.redirects.compressionReport(ids[0]);
    // The whole point: the walk happens once, and the second call costs nothing.
    assert.equal(report.first_hops, 999);
    assert.equal(report.second_hops, 999, "the cached path reports the same length it found");
    assert.equal(report.second_cached, true);
    assert.equal(report.nodes, 1000);
  });

  it("resolves any interior node, not only the head", () => {
    const ids = chain(50);
    assert.equal(service.redirects.resolve(ids[25]).resolved, ids[49]);
    assert.equal(service.redirects.resolve(ids[49]).resolved, ids[49]);
    assert.equal(service.redirects.resolve(ids[49]).hops, 0);
  });

  it("persists across a reopen", () => {
    const ids = chain(20);
    const dbPath = join(dir, "r.db");
    service.close();
    service = new MemoryService({ dbPath });
    // A fresh instance reads the table rather than the in-memory map.
    assert.equal(service.redirects.resolve(ids[0]).resolved, ids[19]);
  });
});

describe("historical resolution", () => {
  it("returns the version effective at a past instant, not the newest", () => {
    const ids = chain(5);
    // Each stage becomes true one hour after the previous one.
    const v1 = service.redirects.resolve(ids[0], base + 30 * 60_000);
    assert.equal(v1.resolved, ids[0], "before stage 1 was effective, stage 0 is current");

    const v2 = service.redirects.resolve(ids[0], base + 90 * 60_000);
    assert.equal(v2.resolved, ids[1]);

    const v3 = service.redirects.resolve(ids[0], base + 2.5 * 3_600_000);
    assert.equal(v3.resolved, ids[2]);

    const latest = service.redirects.resolve(ids[0], null);
    assert.equal(latest.resolved, ids[4]);
  });

  it("caches per coordinate, so one chain serves many historical queries", () => {
    const ids = chain(10);
    const early = service.redirects.resolve(ids[0], at(1.5) as unknown as number);
    void early;
    const past = service.redirects.resolve(ids[0], base + 1.5 * 3_600_000);
    const pastAgain = service.redirects.resolve(ids[0], base + 1.5 * 3_600_000);
    assert.equal(past.resolved, pastAgain.resolved);
    assert.equal(pastAgain.cached, true);
  });
});

describe("cycle rejection", () => {
  it("refuses a direct edge that would close a two-node cycle", () => {
    service.upsert({ id: "a", content: "the alpha fact applies.", topic: "c" });
    service.upsert({ id: "b", content: "the beta fact applies.", topic: "c", replaces: ["a"] });

    // a is already replaced by b, so b -> a closes the loop and leaves neither answerable.
    assert.throws(
      () => service.recordCausal("b", "a", "REPLACED_BY"),
      /would close a cycle: b -> a -> b/,
    );
    // The database is unchanged: the refused write left no partial state.
    assert.equal(service.redirects.successorsOf("b").length, 0);
    assert.equal(service.store.allEdges().filter((edge) => edge.kind === "REPLACED_BY").length, 1);
  });

  it("refuses a self-replacement", () => {
    service.upsert({ id: "solo", content: "the solo fact applies.", topic: "c" });
    assert.throws(() => service.recordCausal("solo", "solo", "REPLACED_BY"), /cycle/);
  });

  it("refuses a long cycle through a bulk link", () => {
    const ids = chain(6);
    assert.throws(
      () => service.bulkLink([{ from: ids[5], to: ids[0], kind: "REPLACED_BY" }]),
      /cycle/,
    );
    // Nothing from the refused batch was written.
    assert.equal(service.redirects.successorsOf(ids[5]).length, 0);
  });

  it("allows a forward chain built by successive supersessions", () => {
    // The control case for the cycle guard: a genuine three-stage chain must be accepted. A guard
    // that rejected this would be worse than no guard.
    service.upsert({ id: "x", content: "the x fact applies.", topic: "z", valid_from: at(0) });
    service.upsert({ id: "y", content: "the y fact applies.", topic: "z", valid_from: at(1), replaces: ["x"] });
    service.upsert({ id: "w", content: "the w fact applies.", topic: "z", valid_from: at(2), replaces: ["y"] });
    assert.equal(service.redirects.resolve("x").resolved, "w");
    assert.equal(service.redirects.verify().ok, true);
  });

  it("rejects a cycle discovered through the index rebuild", () => {
    // Simulate a database written by an older build: insert the raw edges, bypassing the guard.
    service.upsert({ id: "p", content: "the p fact applies.", topic: "q", valid_from: at(0) });
    service.upsert({ id: "q", content: "the q fact applies.", topic: "q", valid_from: at(1) });
    service.store.upsertEdge({ from_id: "p", to_id: "q", kind: "REPLACED_BY" });
    service.store.upsertEdge({ from_id: "q", to_id: "p", kind: "REPLACED_BY" });

    const report = service.redirects.rebuild();
    assert.ok(report.cycles.length >= 1, "the rebuilt index must refuse the cycle it finds");
    assert.ok(report.skipped >= 1);
    // After the rebuild the index is acyclic, so every node resolves.
    const verification = service.redirects.verify();
    assert.equal(verification.cycles.length, 0);
  });
});

describe("structural verification", () => {
  it("reports a healthy index for a well-formed chain", () => {
    chain(10);
    const report = service.redirects.verify();
    assert.equal(report.ok, true);
    assert.equal(report.entries, 9);
    assert.equal(report.nodes_with_successor, 9);
    assert.equal(report.max_chain, 10);
    assert.deepEqual(report.issues, []);
  });

  it("reports the index falling out of step with the graph", () => {
    const ids = chain(4);
    // A raw edge with no index entry: exactly what a partially restored backup looks like.
    service.store.upsertEdge({ from_id: ids[0], to_id: ids[3], kind: "REPLACED_BY" });
    const report = service.redirects.verify();
    assert.equal(report.ok, false);
    assert.ok(report.issues.some((issue) => issue.includes("run rebuild")));
  });

  it("rebuilds from the graph and converges to the same answers", () => {
    const ids = chain(30);
    const before = service.redirects.resolve(ids[0]).resolved;
    const report = service.redirects.rebuild();
    assert.ok(report.entries >= 29);
    assert.equal(service.redirects.resolve(ids[0]).resolved, before);
    assert.equal(service.redirects.verify().ok, true);
  });

  it("survives a rollback without leaving stale shortcuts", () => {
    const ids = chain(3);
    const last = service.upsert({
      id: "chain_throwaway",
      content: "a stage that will be rolled back.",
      topic: "chain",
      valid_from: at(9),
      replaces: [ids[2]],
    });
    assert.equal(service.redirects.resolve(ids[0]).resolved, "chain_throwaway");

    service.rollback(last.commit.id);

    // The rollback removed the node and its REPLACED_BY edge. The index must not still answer
    // with a node that no longer exists.
    const resolved = service.redirects.resolve(ids[0]).resolved;
    assert.equal(resolved, ids[2], `expected the chain to fall back to ${ids[2]}, got ${resolved}`);
  });
});

describe("change notification", () => {
  it("reports a new generation on every structural change", () => {
    const before = service.redirects.generation;
    chain(3);
    const after = service.redirects.generation;
    assert.ok(after > before);
  });
});


describe("transactional redirect integrity", () => {
  it("rejects a second successor without changing history, before or after reopening", () => {
    const ids = chain(2);
    service.upsert({ id: "alternative", content: "alternative stage", valid_from: at(2) });
    assert.throws(() => service.recordCausal(ids[0], "alternative", "REPLACED_BY"), /Conflicting replacement/);
    assert.equal(service.redirects.current(ids[0]), ids[1]);
    assert.equal(service.redirects.verify().ok, true);
    service.close();
    service = new MemoryService({ dbPath: join(dir, "r.db") });
    assert.equal(service.redirects.current(ids[0]), ids[1]);
    assert.equal(service.redirects.verify().ok, true);
  });

  it("does not leak a rolled-back batch into subsequent cycle checks", () => {
    for (const id of ["a", "b", "c"]) service.upsert({ id, content: `distinct stage ${id}` });
    assert.throws(() => service.bulkLink([
      { from: "a", to: "b", kind: "REPLACED_BY" },
      { from: "b", to: "a", kind: "REPLACED_BY" },
    ]), /cycle/);
    assert.equal(service.redirects.current("a"), "a");
    assert.equal(service.redirects.verify().ok, true);
    assert.equal(service.recordCausal("b", "a", "REPLACED_BY").created, true);
    assert.equal(service.redirects.current("b"), "a");
  });

  it("removes a rolled-back edge even when both endpoints survive", () => {
    service.upsert({ id: "a", content: "first fact" });
    service.upsert({ id: "b", content: "second fact" });
    const edge = service.recordCausal("a", "b", "REPLACED_BY");
    assert.equal(service.redirects.current("a"), "b");
    service.rollback(edge.commit.id);
    assert.ok(service.store.getNode("a"));
    assert.ok(service.store.getNode("b"));
    assert.equal(service.redirects.current("a"), "a");
    assert.equal(service.redirects.verify().ok, true);
  });

  it("indexes replacement links supplied through upsert", () => {
    service.upsert({ id: "b", content: "new fact", valid_from: at(1) });
    service.upsert({ id: "a", content: "old fact", valid_from: at(0), links: [{ to: "b", kind: "REPLACED_BY" }] });
    assert.equal(service.redirects.current("a"), "b");
    assert.equal(service.redirects.verify().ok, true);
  });

  it("refreshes a warmed reader when a separate connection commits a replacement", () => {
    service.upsert({ id: "a", content: "first fact" });
    assert.equal(service.redirects.current("a"), "a");
    const writer = new MemoryService({ dbPath: join(dir, "r.db") });
    try {
      writer.upsert({ id: "b", content: "second fact", replaces: ["a"] });
      assert.equal(service.redirects.current("a"), "b");
    } finally {
      writer.close();
    }
  });

  it("detects same-count index and graph disagreement", () => {
    const ids = chain(3);
    service.store.db.prepare("UPDATE memory_redirects SET to_id = ? WHERE from_id = ?").run(ids[2], ids[0]);
    assert.equal(service.redirects.verify().ok, false);
    assert.ok(service.redirects.verify().issues.some(issue => issue.includes("disagree")));
  });
});


it("verifies a stable redirect snapshot inside a transaction", () => {
  const ids = chain(4);
  const report = service.store.db.transaction(() => service.redirects.verify())();
  assert.equal(report.ok, true);
  assert.equal(report.entries, 3);
  assert.equal(report.max_chain, 4);
  assert.equal(service.redirects.current(ids[0]), ids[3]);
});
