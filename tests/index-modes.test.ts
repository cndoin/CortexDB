import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { searchApproximate } from "../src/engine/dense-index.js";
import { HNSW_EXACT_MAX, supportsNativeHnsw } from "../src/engine/hnsw-index.js";
import { cosineSimilarity } from "../src/engine/embedder.js";
import { makeNode } from "../src/engine/node.js";
import { indexCorpus } from "../src/engine/tc-synppr.js";
import { executeRetrievalPlan } from "../src/engine/retrieval-mixed.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import type { RoutePlan } from "../src/engine/router.js";
import { buildPackedAdjacency, packedLookups } from "../src/engine/graph-adjacency.js";
import type { MemoryEdge } from "../src/engine/types.js";
import { GraphSnapshot } from "../src/storage/graph-snapshot.js";
import { packVector, unpackVector } from "../src/engine/embedder.js";
import { decodeEmbedding, embeddingStorage, quantizeEmbedding } from "../src/storage/embedding-codec.js";
import { MemoryService } from "../src/storage/service.js";

test("IVF and PQ preserve eligible candidates and rescore exactly; small HNSW explicitly falls back", () => {
  const vectors = new Map<string, Float32Array>(Array.from({ length: 400 }, (_, index) => {
    const angle = index * Math.PI / 400;
    return [`item-${index}`, Float32Array.of(Math.cos(angle), Math.sin(angle), 0.01)] as const;
  }));
  vectors.set("wrong-dimensions", Float32Array.of(1));
  const query = vectors.get("item-20")!;
  const eligible = (id: string) => Number(id.split("-")[1]) % 2 === 0;
  for (const mode of ["ivf", "ivf-pq"] as const) {
    const hits = searchApproximate(mode, vectors, query, eligible, 5);
    assert.ok(hits);
    assert.ok(hits.every(({ id }) => eligible(id)));
    assert.ok(hits.find(({ id }) => id === "item-20")!.score > 0.999);
  }
  assert.deepEqual(searchApproximate("ivf-pq", new Map(), query, eligible, 5), []);
  // This is an intentional exact-search signal, not an optional native skip.
  assert.equal(searchApproximate("hnsw", vectors, query, eligible, 5), undefined);
});

test("routed HNSW small corpus performs exact scoring and keeps the live eligible nearest neighbours", () => {
  const count = HNSW_EXACT_MAX - 1;
  const vectors = new Map(Array.from({ length: count }, (_, i) => {
    const angle = i * Math.PI / count;
    return [`item-${i}`, Float32Array.of(Math.cos(angle), Math.sin(angle), 0.01)] as const;
  }));
  vectors.set("item-512", Float32Array.of(100)); // live, but wrong dimensions
  const query = vectors.get("item-20")!;
  const nodes = [...vectors.keys()].map((id, i) => makeNode({
    id, content: `synthetic numbered fact ${i}`, invalidated_at: Number(id.split("-")[1]) % 2 ? "2026-01-02T00:00:00.000Z" : null,
  }));
  const corpus = indexCorpus(nodes, [], vectors, "synthetic-vector-fixture");
  const plan: RoutePlan = {
    intent: "entity", confidence: 1, paths: [{ path: "vector", weight: 1, limit: 5 }],
    nodeBudget: 0, maxHops: 0, local: false, reasons: [], version: 1,
  };
  const config = { ...DEFAULT_CONFIG, now: Date.parse("2026-01-03T00:00:00.000Z"), topK: 5 };
  const exact = [...vectors.entries()].filter(([id,vector]) => vector.length === query.length && Number(id.split("-")[1]) % 2 === 0)
    .map(([id, vector]) => ({ id, score: cosineSimilarity(query, vector) }))
    .sort((a,b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, 5);
  const result = executeRetrievalPlan(corpus, "synthetic query", plan, config, {
    historical: false, queryEmbedding: query, vectorIndex: "hnsw",
  });
  assert.deepEqual(result.paths[0].candidates.map(({ id, score }) => ({ id, score })), exact);
  assert.equal(result.fused[0].id, "item-20");
  assert.ok(plan.reasons.some(r => r.includes("hnsw intentionally bypassed")));
  assert.ok(plan.reasons.some(r => r.includes("exact scan of the eligible scope")));
  assert.equal(searchApproximate("hnsw", vectors, query, () => true, 5), undefined);
});

test("Intel macOS HNSW capability is explicit and large scoped fallback returns exact live neighbours", () => {
  assert.equal(supportsNativeHnsw("darwin","x64"),false);
  for(const [platform,arch] of [["darwin","arm64"],["linux","x64"],["win32","x64"]]) {
    assert.equal(supportsNativeHnsw(platform,arch),true);
  }
  const count=HNSW_EXACT_MAX+32;
  const vectors=new Map(Array.from({length:count},(_,i)=>{
    const angle=i*Math.PI/count;
    return [`item-${i}`,Float32Array.of(Math.cos(angle),Math.sin(angle),0.01)] as const;
  }));
  vectors.set("item-999",Float32Array.of(100));
  const query=vectors.get("item-20")!;
  const nodes=[...vectors.keys()].map((id,i)=>makeNode({
    id,content:`synthetic numbered fact ${i}`,invalidated_at:Number(id.split("-")[1])%2
      ? "2026-01-02T00:00:00.000Z" : null,
  }));
  const corpus=indexCorpus(nodes,[],vectors,"intel-fallback-fixture");
  const plan:RoutePlan={intent:"entity",confidence:1,paths:[{path:"vector",weight:1,limit:5}],
    nodeBudget:0,maxHops:0,local:false,reasons:[],version:1};
  const config={...DEFAULT_CONFIG,now:Date.parse("2026-01-03T00:00:00.000Z"),topK:5};
  const exact=[...vectors.entries()].filter(([id,vector])=>vector.length===query.length&&Number(id.split("-")[1])%2===0)
    .map(([id,vector])=>({id,score:cosineSimilarity(query,vector)}))
    .sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,5);
  // On Intel the actual HNSW route must bypass its unsafe binding. All other
  // platforms test the same exact scoped scoring oracle; native recall retains
  // its separate strict test below.
  const out=executeRetrievalPlan(corpus,"synthetic query",plan,config,{historical:false,queryEmbedding:query,
    vectorIndex:supportsNativeHnsw()?"exact":"hnsw"});
  assert.deepEqual(out.paths[0].candidates.map(({id,score})=>({id,score})),exact);
  assert.ok(plan.reasons.some(r=>r.includes("exact scan of the eligible scope")));
  if(!supportsNativeHnsw())assert.ok(plan.reasons.some(r=>r.includes("unavailable on Intel macOS")));
});

test("IVF, IVF-PQ and available native HNSW achieve high top-10 recall on 600 clustered 64-d embeddings", () => {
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
  const verify = (mode: "ivf" | "ivf-pq" | "hnsw", hits: NonNullable<ReturnType<typeof searchApproximate>>) => {
    assert.ok(hits.every(({id, score}) => eligible(id)
      && score === cosineSimilarity(query, vectors.get(id)!)), `${mode} returned non-eligible or inaccurately rescored candidates`);
    const top10 = hits.sort((a, b) => b.score - a.score).slice(0, 10).map((x) => x.id);
    const recall = top10.filter((id) => truth.has(id)).length / exact.length;
    assert.ok(recall >= 0.8, `${mode} recall@10 dropped to ${recall}`);
  };
  for (const mode of ["ivf", "ivf-pq"] as const) {
    const hits = searchApproximate(mode, vectors, query, eligible, 10);
    assert.ok(hits);
    verify(mode, hits);
  }
  if (!supportsNativeHnsw()) {
    assert.equal(searchApproximate("hnsw", vectors, query, eligible, 10), undefined);
    return;
  }
  let installed: boolean;
  try {
    createRequire(import.meta.url)("usearch");
    installed = true;
  } catch { installed = false; }
  if (!installed) {
    assert.equal(searchApproximate("hnsw", vectors, query, eligible, 10), undefined);
    return;
  }
  // Each independently built native graph may legitimately request exact
  // fallback if too few scoped candidates are returned. Do not let all builds
  // bypass the installed-native coverage; every actual native answer must pass.
  let nativeAnswers = 0;
  for (let build = 0; build < 3; build++) {
    const hits = searchApproximate("hnsw", new Map(vectors), query, eligible, 10);
    if (hits !== undefined) {
      nativeAnswers++;
      verify("hnsw", hits);
    }
  }
  assert.ok(nativeAnswers > 0, "installed HNSW never produced a native candidate pool");
  // Exercise all eight clusters and both eligible partitions. A good first
  // answer does not imply that the remaining clusters stayed connected.
  const snapshot = new Map(vectors);
  for (let i = 1; i < clusters; i++) {
    const q = vectors.get("c-" + i)!;
    const allowed = (id: string) => Number(id.slice(2)) % 2 === i % 2;
    const expected = new Set([...vectors.keys()].filter(allowed)
      .map(id => ({ id, score: cosineSimilarity(q, vectors.get(id)!) }))
      .sort((a, b) => b.score - a.score).slice(0, 10).map(x => x.id));
    const hits = searchApproximate("hnsw", snapshot, q, allowed, 10);
    if (!hits) continue; // A sparse pool routes to the scoped exact scan.
    assert.ok(hits.every(x => allowed(x.id) && x.score === cosineSimilarity(q, vectors.get(x.id)!)));
    const found = hits.sort((a, b) => b.score - a.score).slice(0, 10);
    assert.ok(new Set(found.filter(x => expected.has(x.id)).map(x => x.id)).size >= 8,
      "HNSW recall@10 dropped below 0.8 for cluster " + i);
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
