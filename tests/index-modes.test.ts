import assert from "node:assert/strict";
import { test } from "node:test";
import { searchApproximate } from "../src/engine/dense-index.js";
import { buildPackedAdjacency, packedLookups } from "../src/engine/graph-adjacency.js";
import type { MemoryEdge } from "../src/engine/types.js";
import { GraphSnapshot } from "../src/storage/graph-snapshot.js";
import { packVector, unpackVector } from "../src/engine/embedder.js";
import { decodeEmbedding, embeddingStorage, quantizeEmbedding } from "../src/storage/embedding-codec.js";
import { MemoryService } from "../src/storage/service.js";

test("IVF, PQ and installed HNSW preserve eligible candidates and rescore exactly", () => {
  const vectors = new Map<string, Float32Array>(Array.from({ length: 400 }, (_, index) => {
    const angle = index * Math.PI / 400;
    return [`item-${index}`, Float32Array.of(Math.cos(angle), Math.sin(angle), 0.01)] as const;
  }));
  vectors.set("wrong-dimensions", Float32Array.of(1));
  const query = vectors.get("item-20")!;
  const eligible = (id: string) => Number(id.split("-")[1]) % 2 === 0;
  for (const mode of ["ivf", "ivf-pq", "hnsw"] as const) {
    const hits = searchApproximate(mode, vectors, query, eligible, 5);
    if (mode === "hnsw" && hits === undefined) continue;
    assert.ok(hits);
    assert.ok(hits.every(({ id }) => eligible(id)));
    assert.ok(hits.find(({ id }) => id === "item-20")!.score > 0.999);
  }
  assert.deepEqual(searchApproximate("ivf-pq", new Map(), query, eligible, 5), []);
});

test("IVF and IVF-PQ achieve high top-10 recall on clustered 64-d dense embeddings", () => {
  const dims = 64;
  const clusters = 8;
  let state = 0x12345678;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const centroids = Array.from({ length: clusters }, () => {
    const v = Float32Array.from({ length: dims }, () => rand() * 2 - 1);
    const norm = Math.hypot(...v);
    return v.map((x) => x / norm);
  });
  const vectors = new Map<string, Float32Array>();
  for (let i = 0; i < 600; i++) {
    const c = centroids[i % clusters];
    const v = Float32Array.from({ length: dims }, (_, d) => c[d] + 0.08 * (rand() * 2 - 1));
    const norm = Math.hypot(...v);
    vectors.set(`c-${i}`, v.map((x) => x / norm));
  }
  const query = vectors.get("c-0")!;
  const eligible = (id: string) => Number(id.slice(2)) % 2 === 0;
  const exact = [...vectors.entries()]
    .filter(([id]) => eligible(id))
    .map(([id, vec]) => ({ id, score: vec.reduce((s, v, i) => s + v * query[i], 0) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 10)
    .map((x) => x.id);
  const truth = new Set(exact);
  for (const mode of ["ivf", "ivf-pq", "hnsw"] as const) {
    const hits = searchApproximate(mode, vectors, query, eligible, 10);
    if (mode === "hnsw" && hits === undefined) continue;
    assert.ok(hits);
    const top10 = hits.sort((a, b) => b.score - a.score).slice(0, 10).map((x) => x.id);
    const recall = top10.filter((id) => truth.has(id)).length / exact.length;
    assert.ok(recall >= 0.8, `${mode} recall@10 dropped to ${recall}`);
  }
});

test("INT8 storage reduces vector bytes and validates the encoding scale", () => {
  assert.equal(embeddingStorage({}), "float32");
  assert.equal(embeddingStorage({ CORTEXDB_VECTOR_STORAGE: "int8" }), "int8");
  assert.throws(() => embeddingStorage({ CORTEXDB_VECTOR_STORAGE: "invalid" }), /float32 or int8/);
  const packed = packVector(Float32Array.from({ length: 64 }, (_, i) => Math.sin(i) / 6));
  const quantized = quantizeEmbedding(packed, 64);
  assert.ok(quantized.length < packed.length / 2);
  const restored = unpackVector(decodeEmbedding(quantized, 64));
  assert.ok(Math.abs(restored.reduce((s, v) => s + v * v, 0) - 1) < 1e-6);
  assert.equal(decodeEmbedding(packed, 64), packed);
  assert.equal(quantizeEmbedding(packed, 8), packed);
  const damaged = Buffer.from(quantized);
  damaged.writeDoubleLE(0, 4);
  assert.throws(() => decodeEmbedding(damaged, 64), /scale/);
  const invalid = packVector(Float32Array.from({ length: 64 }, () => NaN));
  assert.equal(quantizeEmbedding(invalid, 64), invalid);
});

test("archiving and restoring a linked fact remaps the active graph without mutating old readers", () => {
  const service = new MemoryService({ dbPath: ":memory:", persistGraph: true, lowMemory: false });
  try {
    service.bulkLoad([{ id: "a", content: "invoice records" }, { id: "b", content: "audit log" }]);
    service.bulkLink([{ from: "a", to: "b", kind: "SUPPORTS" }]);
    const before = service.indexed;
    assert.equal(before.outEdges.get("a")?.length, 1);
    service.archive(["b"]);
    assert.equal(service.graphCacheStatus().status, "remapped");
    assert.equal(service.indexed.outEdges.get("a"), undefined);
    assert.equal(before.outEdges.get("a")?.length, 1);
    service.archive(["b"], { archived: false });
    assert.equal(service.graphCacheStatus().status, "remapped");
    assert.deepEqual(service.indexed.inEdges.get("b"), before.inEdges.get("b"));
  } finally {
    service.close();
  }
});

test("packed snapshots extend, reopen, and recover from an invalid cache", () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  const db = service.store.db;
  try {
    const ids = ["a", "b", "c"];
    let nextEdgeId = 0;
    const edge = (from_id: string, to_id: string): MemoryEdge => ({
      id: ++nextEdgeId, from_id, to_id, kind: "SUPPORTS", weight: 0.5, coactivation_count: 0,
    });
    const edges = [edge("a", "b"), edge("a", "missing")];
    const revision = () => db.pragma("data_version", { simple: true }) as number;
    const snapshot = new GraphSnapshot(db);
    const initial = snapshot.get(ids, edges, revision());
    assert.equal(snapshot.status, "rebuilt");
    assert.equal(snapshot.get(ids, edges, revision()), initial);
    assert.equal(snapshot.status, "reused");
    const next = [...edges, edge("a", "c"), edge("a", "b")];
    const value = snapshot.get(ids, next, revision());
    assert.equal(snapshot.status, "extended");
    const { outEdges, inEdges } = packedLookups(ids, next, value);
    assert.deepEqual(outEdges.get("a"), [next[0], next[2], next[3]]);
    assert.deepEqual(inEdges.get("c"), [next[2]]);
    assert.equal(outEdges.get("missing"), undefined);
    assert.equal(outEdges.get("b"), undefined);
    const reload = new GraphSnapshot(db);
    assert.deepEqual(reload.get(ids, next, revision()), value);
    assert.equal(reload.status, "loaded");
    db.exec("UPDATE graph_snapshot SET checksum = 'invalid'");
    const rebuilt = new GraphSnapshot(db);
    assert.deepEqual(rebuilt.get(ids, next, revision()), value);
    assert.equal(rebuilt.status, "rebuilt");
    const changed = ["missing", "c", "a"];
    const appended = [...next, edge("missing", "a"), edge("a", "a")];
    assert.deepEqual(rebuilt.get(changed, appended, revision()), buildPackedAdjacency(changed, appended));
    assert.equal(rebuilt.status, "remapped");
    const reopened = new GraphSnapshot(db);
    assert.deepEqual(reopened.get(changed, appended, revision()), buildPackedAdjacency(changed, appended));
    assert.equal(reopened.status, "loaded");
    for (const order of [["c", "b", "missing", "a"], ["a"], [], ids]) {
      assert.deepEqual(reopened.get(order, appended, revision()), buildPackedAdjacency(order, appended));
      assert.equal(reopened.status, "remapped");
    }
    assert.deepEqual(reopened.get(ids, next, revision()), buildPackedAdjacency(ids, next));
    assert.equal(reopened.status, "rebuilt");
  } finally {
    service.close();
  }
});

import { hotVectorLimit, TieredVectors } from "../src/storage/tiered-vectors.js";

test("cold vectors decode on demand and LRU capacity counts distinct hashes", () => {
  assert.equal(hotVectorLimit("0"), 0);
  for (const invalid of ["", "1.5", -1, Infinity, "9007199254740992"]) {
    assert.throws(() => hotVectorLimit(invalid), /HOT_VECTORS/);
  }
  const cold = new Map(["a", "b", "c"].map((key, index) =>
    [key, packVector(Float32Array.of(index))] as const));
  const ids = new Map([["a", "a"], ["duplicate", "a"], ["b", "b"], ["c", "c"]]);
  const cache = new TieredVectors(ids, cold, 1, 2);
  const a = cache.get("a");
  const b = cache.get("b");
  assert.equal(cache.get("duplicate"), a);
  cache.get("c");
  assert.equal(cache.get("a"), a);
  assert.notEqual(cache.get("b"), b);
  assert.equal(cache.get("unknown"), undefined);
  assert.deepEqual([...cache.values()].map(v => v[0]), [0, 0, 1, 2]);
  const seen = new Map();
  cache.forEach((v, id) => seen.set(id, v));
  assert.deepEqual(seen, new Map(cache));
  const uncached = new TieredVectors(ids, cold, 1, 0);
  assert.notEqual(uncached.get("a"), uncached.get("a"));
});


test("HNSW exact scoped fallback is complete for selective filters, including without the native addon", () => {
  const vectors = new Map<string, Float32Array>();
  for (let i = 0; i < 12000; i++) {
    const theta = i / 12000 * Math.PI;
    vectors.set(`v-${i}`, Float32Array.of(Math.cos(theta), Math.sin(theta)));
  }
  vectors.set("v-12000", Float32Array.of(1)); // matching filter, incompatible dimension
  const query = Float32Array.of(1, 0);
  const eligible = (id: string) => Number(id.slice(2)) % 100 === 0;
  const expected = [...vectors].filter(([id, v]) => eligible(id) && v.length === query.length)
    .map(([id, v]) => ({ id, score: v[0] }));
  const hits = searchApproximate("hnsw", vectors, query, eligible, 10);
  assert.deepEqual(hits, expected);
  assert.deepEqual(searchApproximate("hnsw", vectors, query, () => false, 10), []);
});

test("HNSW uses separate native snapshots for different embedding dimensions", () => {
  const vectors = new Map<string, Float32Array>();
  for (let i = 0; i < 600; i++) {
    const theta = i / 600 * Math.PI;
    vectors.set(`two-${i}`, Float32Array.of(Math.cos(theta), Math.sin(theta)));
    vectors.set(`three-${i}`, Float32Array.of(Math.cos(theta), Math.sin(theta), 0));
  }
  const a = searchApproximate("hnsw", vectors, Float32Array.of(1, 0), () => true, 10);
  if (a === undefined) return; // optional native library
  const b = searchApproximate("hnsw", vectors, Float32Array.of(1, 0, 0), () => true, 10);
  assert.ok(b?.length);
  assert.ok(a.every(hit => hit.id.startsWith("two-")));
  assert.ok(b.every(hit => hit.id.startsWith("three-")));
});
