import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { buildRetrievers } from "../src/benchmark/retrievers.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

function fixture() {
  const service = new MemoryService({ dbPath: ":memory:", config: { trace: false } });
  const valid_from = "2026-01-01T00:00:00.000Z";
  const dead = Array.from({ length: 48 }, (_, i) => ({
    id: "dead_" + i, content: "quasar quasar quasar " + i, valid_from,
  }));
  service.bulkLoad([
    ...dead,
    { id: "live", content: "The quasar was described in an astronomy research note.", valid_from },
    { id: "other", content: "A ceramic teapot contains hot water.", valid_from },
  ]);
  service.bulkInvalidate(dead.map(({ id }) => ({ id, at: "2026-01-02T00:00:00.000Z" })));
  service.refresh(Date.parse("2026-01-03T00:00:00.000Z"));
  return service;
}

describe("benchmark baseline contracts", () => {
  it("finds live BM25 matches behind more than four times k invalidated matches", () => {
    const service = fixture();
    try {
      const raw = service.store.ftsSearch("quasar", 50);
      assert.equal(raw.findIndex((hit) => hit.id === "live") + 1, 49);
      const { retrievers } = buildRetrievers(service.store);
      const bm25 = retrievers.find((r) => r.name === "BM25-Filtered")!;
      assert.deepEqual(bm25.search("quasar", 10).map((hit) => hit.id), ["live"]);
      assert.deepEqual(bm25.search("zzzzzzzzzz", 10), []);
      assert.deepEqual(bm25.search("quasar", 0), []);
    } finally {
      service.close();
    }
  });

  it("filters valid-time expiry consistently when transaction time is still open", () => {
    const service = new MemoryService({ dbPath: ":memory:" });
    try {
      service.bulkLoad([{
        id: "expired", content: "Expired quasar setting",
        valid_from: "2026-01-01T00:00:00Z", valid_to: "2026-01-02T00:00:00Z",
      }]);
      service.refresh(Date.parse("2026-01-03T00:00:00Z"));
      assert.equal(service.store.getNode("expired")?.invalidated_at, null);
      assert.equal(service.store.ftsSearch("quasar", 10)[0]?.id, "expired");
      const { retrievers } = buildRetrievers(service.store);
      for (const baseline of retrievers.filter((r) => r.tier === "fair")) {
        assert.deepEqual(baseline.search("quasar", 10), [], baseline.name);
      }
    } finally {
      service.close();
    }
  });

  it("abstains with an empty static PageRank seed and keeps the positive control stable", () => {
    const service = fixture();
    try {
      const { retrievers } = buildRetrievers(service.store);
      const staticPpr = retrievers.find((r) => r.name === "Static-Graph-PPR-Filtered")!;
      const first = staticPpr.search("teapot", 10);
      assert.equal(first[0]?.id, "other");
      assert.deepEqual(staticPpr.search("zzzzzzzzzz", 10), []);
      assert.deepEqual(staticPpr.search("teapot", 10), first);
    } finally {
      service.close();
    }
  });

  it("distinguishes static sparse seeds, dense cosine and lexical/neural blending", () => {
    const service = fixture();
    try {
      // Synthetic vectors are metadata fixtures, not model-quality evidence.
      const vectors = new Map([["live", new Float32Array([1, 0])], ["other", new Float32Array([0, 1])]]);
      const { retrievers } = buildRetrievers(service.store, { ...DEFAULT_CONFIG, seedMode: "blended" }, vectors, "synthetic");
      assert.equal(retrievers.find((r) => r.name === "Static-Graph-PPR-Filtered")?.representation, "Sparse TF-IDF cosine seeds");
      assert.equal(retrievers.find((r) => r.name === "Dense-Neural-Filtered")?.representation, "Dense cosine (synthetic)");
      assert.equal(retrievers.find((r) => r.name === "TC-SynPPR")?.representation, "Blended seeds (sparse TF-IDF + synthetic)");
    } finally {
      service.close();
    }
  });
});
