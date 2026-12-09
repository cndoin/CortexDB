/**
 * The propagation matrix through the REAL write path (module 03).
 *
 * The unit tests in synppr2.test.ts construct nodes and edges directly, which is right for testing the
 * arithmetic. This file goes through MemoryService instead, because the matrix has a dependency the
 * arithmetic tests cannot see: the stored `weight` column. An earlier version of `edgeWeight()` ignored
 * it, which silently reduced every transition to φ alone and made REPLACED_BY lose the 2x that makes
 * the redirect win. Nothing in the arithmetic tests could catch that -- only a fixture built through
 * the service, where the weight is actually written, can.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildTransitions, indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { nodeFromRow } from "../src/engine/node.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { FULL_WEIGHTS, basisOf } from "../src/engine/weights.js";

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-matrix-"));
  service = new MemoryService({ dbPath: join(dir, "m.db") });
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-01-02T00:00:00Z");

function graph() {
  const nodes = (service.store.allNodes(true) as Record<string, unknown>[]).map(nodeFromRow);
  const corpus = indexCorpus(nodes, service.store.allEdges() as never);
  return { corpus, config: { ...DEFAULT_CONFIG, now: NOW, trace: false } };
}

describe("stored edge weight reaches the matrix", () => {
  it("keeps the explicit base weight given to bulkLink", () => {
    // The regression this test exists for: bulkLink accepted {from,to,kind} and wrote weight 1 for
    // every kind, so a fixture that asked for 1.8 got 1.0 and the "competing strengths" case became a
    // tie. A default of the type's φ is right; dropping the caller's value is not.
    service.bulkLoad([
      { id: "hub", content: "the hub fact", topic: "t" },
      { id: "strong", content: "the strongly linked fact", topic: "t" },
      { id: "weak", content: "the weakly linked fact", topic: "t" },
    ]);
    service.bulkLink([
      { from: "hub", to: "strong", kind: "SUPPORTS", weight: 3 },
      { from: "hub", to: "weak", kind: "SUPPORTS", weight: 1 },
    ]);

    const edges = service.store.allEdges();
    assert.equal(Number(edges.find((edge) => edge.to_id === "strong")!.weight), 3);
    assert.equal(Number(edges.find((edge) => edge.to_id === "weak")!.weight), 1);

    const { corpus, config } = graph();
    const row = buildTransitions(corpus, config).transitions.get("hub")!;
    // 3:1 -> 0.75:0.25. With the weight dropped this row would be 0.5:0.5.
    assert.ok(Math.abs(row.find(([id]) => id === "strong")![1] - 0.75) < 1e-12);
    assert.ok(Math.abs(row.find(([id]) => id === "weak")![1] - 0.25) < 1e-12);
  });

  it("defaults the stored weight to the type's φ when the caller gives none", () => {
    service.bulkLoad([
      { id: "a", content: "one", topic: "t" },
      { id: "b", content: "two", topic: "t" },
    ]);
    service.bulkLink([{ from: "a", to: "b", kind: "CONSTRAINED_BY" }]);
    const edge = service.store.allEdges()[0];
    assert.equal(Number(edge.weight), 1.5);
  });

  it("keeps the supersession edge at 2.0 so the redirect outweighs a similarity", () => {
    service.upsert({ id: "old", content: "records go to the events bucket", valid_from: "2026-01-01T00:00:00.000Z", topic: "t" });
    service.upsert({
      id: "new",
      content: "records go to the audit stream",
      valid_from: "2026-01-01T06:00:00.000Z",
      replaces: ["old"],
      topic: "t",
    });
    const edge = service.store.allEdges().find((candidate) => candidate.kind === "REPLACED_BY")!;
    assert.equal(Number(edge.weight), 2.0);

    const { corpus, config } = graph();
    // The redirect row is a hard 1.0 into the successor, which is what routes stale vocabulary to the
    // live fact. Dropping the weight would not change THIS row (it is the only one) but would change
    // every row where a replacement competes with a similarity.
    assert.deepEqual(buildTransitions(corpus, config).transitions.get("old"), [["new", 1]]);
  });

  it("survives a reopen: the weight is in the database, not in memory", () => {
    const dbPath = join(dir, "m.db");
    service.bulkLoad([
      { id: "x", content: "one", topic: "t" },
      { id: "y", content: "two", topic: "t" },
    ]);
    service.bulkLink([{ from: "x", to: "y", kind: "SUPPORTS", weight: 2.5 }]);
    service.close();

    service = new MemoryService({ dbPath });
    assert.equal(Number(service.store.allEdges()[0].weight), 2.5);
  });
});

describe("node-level weighting is where validity and authority actually act", () => {
  it("drops an expired fact from the ranking regardless of the matrix", () => {
    // This documents a measured finding rather than a design intention: the temporal factor in the
    // matrix showed no ablation difference because `isTrueAt` already refuses to rank an expired node.
    // The gate that matters is here, at the node, not in the transition row.
    service.bulkLoad([
      { id: "live", content: "the timeout is ninety seconds", topic: "t", valid_from: "2026-01-01T00:00:00.000Z", recorded_at: "2026-01-01T00:00:00.000Z" },
      { id: "expired", content: "the timeout is thirty seconds", topic: "t", valid_from: "2026-01-01T00:00:00.000Z", valid_to: "2026-01-01T06:00:00.000Z", recorded_at: "2026-01-01T00:00:00.000Z" },
    ]);

    for (const weights of [basisOf(FULL_WEIGHTS), FULL_WEIGHTS]) {
      const { corpus, config } = graph();
      const trace = retrieve(corpus, "the timeout is thirty seconds", { config: { ...config, weights } });
      const ids = trace.ranked.map((entry) => entry.node.id);
      assert.equal(ids.includes("expired"), false, "an expired fact must never rank");
    }
  });

  it("drops a fact dated in the future regardless of the matrix", () => {
    service.bulkLoad([
      { id: "now", content: "deploys run on tuesdays", topic: "t", valid_from: "2026-01-01T00:00:00.000Z", recorded_at: "2026-01-01T00:00:00.000Z" },
      { id: "scheduled", content: "deploys move to wednesdays", topic: "t", valid_from: "2030-01-01T00:00:00.000Z", recorded_at: "2026-01-01T00:00:00.000Z" },
    ]);

    const { corpus, config } = graph();
    for (const weights of [basisOf(FULL_WEIGHTS), FULL_WEIGHTS]) {
      const trace = retrieve(corpus, "deploys move to wednesdays", { config: { ...config, weights } });
      assert.equal(trace.ranked.map((entry) => entry.node.id).includes("scheduled"), false);
    }
  });

  it("weights a stated fact's activity above an inferred one at the node level", () => {
    service.upsert({ id: "stated", content: "the retention window is thirty days", source: "USER_STATED" });
    service.upsert({ id: "inferred", content: "the retention window might be thirty days", source: "AI_INFERRED" });
    const { corpus, config } = graph();
    const stated = corpus.nodes.get("stated")!;
    const inferred = corpus.nodes.get("inferred")!;
    assert.equal(stated.alpha, 1);
    assert.equal(inferred.alpha, 0.6);
    void config;
  });
});
