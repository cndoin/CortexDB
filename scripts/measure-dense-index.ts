/**
 * Dense ANN, INT8 storage, TieredVectors and persistent GraphSnapshot benchmark (module 08).
 *
 * Uses deterministic clustered 384-d unit vectors (64 topic clusters + isotropic noise) so
 * approximate nearest-neighbour indexes are measured on a realistic clustered geometry rather
 * than uniform hypersphere noise. Reports exact linear scan alongside IVF, IVF-PQ and optional
 * USearch HNSW for both unfiltered and 50%-filtered queries, plus INT8 storage savings and
 * persistent SQLite CSR reload/extend latency.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cosineSimilarity, normalizeVector, packVector, unpackVector } from "../src/engine/embedder.js";
import { searchApproximate } from "../src/engine/dense-index.js";
import type { MemoryEdge } from "../src/engine/types.js";
import { decodeEmbedding, quantizeEmbedding } from "../src/storage/embedding-codec.js";
import { GraphSnapshot } from "../src/storage/graph-snapshot.js";
import { MemoryService } from "../src/storage/service.js";
import { TieredVectors } from "../src/storage/tiered-vectors.js";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand: () => number): number {
  const u = Math.max(1e-12, rand());
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function makeClusteredVectors(count: number, dims: number, clusters: number, seed: number): Map<string, Float32Array> {
  const rand = mulberry32(seed);
  const centroids = Array.from({ length: clusters }, () => {
    const v = new Float32Array(dims);
    for (let d = 0; d < dims; d++) v[d] = gaussian(rand);
    return normalizeVector(v);
  });
  const vectors = new Map<string, Float32Array>();
  for (let i = 0; i < count; i++) {
    const base = centroids[i % clusters];
    const v = new Float32Array(dims);
    for (let d = 0; d < dims; d++) v[d] = base[d] + 0.35 * gaussian(rand);
    vectors.set(`v-${i}`, normalizeVector(v));
  }
  return vectors;
}

function exactTopK(
  vectors: ReadonlyMap<string, Float32Array>,
  query: Float32Array,
  eligible: (id: string) => boolean,
  limit: number,
): string[] {
  const scored: { id: string; score: number }[] = [];
  for (const [id, vec] of vectors) {
    if (!eligible(id)) continue;
    scored.push({ id, score: cosineSimilarity(query, vec) });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored.slice(0, limit).map((x) => x.id);
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function recallAtK(predicted: string[], truth: string[]): number {
  const set = new Set(truth);
  let hits = 0;
  for (const id of predicted) if (set.has(id)) hits++;
  return truth.length ? hits / truth.length : 1;
}

function benchSize(size: number, dims = 384, queriesCount = 20, topK = 10): void {
  const vectors = makeClusteredVectors(size, dims, 64, 0x20261214 ^ size);
  const queryVecs = Array.from({ length: queriesCount }, (_, i) => vectors.get(`v-${Math.floor((i * size) / queriesCount)}`)!);
  const allEligible = () => true;
  const halfEligible = (id: string) => Number(id.slice(2)) % 2 === 0;
  const onePercentEligible = (id: string) => Number(id.slice(2)) % 100 === 0;

  console.log(`\n=== Dense ANN benchmark: N=${size.toLocaleString()}, dim=${dims}, queries=${queriesCount}, topK=${topK} ===`);

  for (const [label, eligible] of [["unfiltered", allEligible], ["50%-filtered", halfEligible], ["1%-filtered", onePercentEligible]] as const) {
    const exactTimes: number[] = [];
    const truths: string[][] = [];
    for (const q of queryVecs) {
      const t0 = process.hrtime.bigint();
      const top = exactTopK(vectors, q, eligible, topK);
      exactTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
      truths.push(top);
    }
    const exactP50 = percentile(exactTimes, 0.5);
    const exactP95 = percentile(exactTimes, 0.95);
    console.log(`  [${label}]`);
    console.log(`    exact   build=   0.0 ms  p50=${exactP50.toFixed(2).padStart(6)} ms  p95=${exactP95.toFixed(2).padStart(6)} ms  recall@10=100.0%`);

    for (const mode of ["ivf", "ivf-pq", "hnsw"] as const) {
      // First query builds the WeakMap-cached index
      const b0 = process.hrtime.bigint();
      const probe = searchApproximate(mode, vectors, queryVecs[0], eligible, topK);
      const buildMs = Number(process.hrtime.bigint() - b0) / 1e6;
      if (probe === undefined) {
        console.log(`    ${mode.padEnd(7)} unavailable (fallback to exact)`);
        continue;
      }
      const times: number[] = [];
      let totalRecall = 0;
      for (let i = 0; i < queryVecs.length; i++) {
        const t0 = process.hrtime.bigint();
        const hits = searchApproximate(mode, vectors, queryVecs[i], eligible, topK);
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        const top = (hits ?? [])
          .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
          .slice(0, topK)
          .map((x) => x.id);
        totalRecall += recallAtK(top, truths[i]);
      }
      const p50 = percentile(times, 0.5);
      const p95 = percentile(times, 0.95);
      const recall = (totalRecall / queryVecs.length) * 100;
      console.log(
        `    ${mode.padEnd(7)} build=${buildMs.toFixed(1).padStart(6)} ms  p50=${p50.toFixed(2).padStart(6)} ms  p95=${p95.toFixed(2).padStart(6)} ms  recall@10=${recall.toFixed(1).padStart(5)}%`,
      );
    }
  }
}

function benchInt8AndTiered(size = 10_000, dims = 384): void {
  const vectors = makeClusteredVectors(size, dims, 64, 0x8888);
  let f32Bytes = 0;
  let i8Bytes = 0;
  let maxCosErr = 0;
  let sumCosErr = 0;
  const cold = new Map<string, Buffer>();
  const ids = new Map<string, string>();
  const query = vectors.get("v-0")!;

  for (const [id, vec] of vectors) {
    const packed = packVector(vec);
    const q = quantizeEmbedding(packed, dims);
    f32Bytes += packed.length;
    i8Bytes += q.length;
    cold.set(id, q);
    ids.set(id, id);
    const decoded = unpackVector(decodeEmbedding(q, dims));
    const err = Math.abs(cosineSimilarity(query, vec) - cosineSimilarity(query, decoded));
    if (err > maxCosErr) maxCosErr = err;
    sumCosErr += err;
  }

  const tiered = new TieredVectors(ids, cold, dims, 1000);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 2000; i++) tiered.get(`v-${i % 1500}`);
  const decodeMs = Number(process.hrtime.bigint() - t0) / 1e6;

  console.log(`\n=== INT8 storage & TieredVectors (N=${size.toLocaleString()}, dim=${dims}) ===`);
  console.log(`  float32 bytes=${(f32Bytes / 1024 / 1024).toFixed(2)} MiB  int8 bytes=${(i8Bytes / 1024 / 1024).toFixed(2)} MiB  saving=${((1 - i8Bytes / f32Bytes) * 100).toFixed(1)}%`);
  console.log(`  int8 cosine error: mean=${(sumCosErr / size).toFixed(6)}  max=${maxCosErr.toFixed(6)}`);
  console.log(`  TieredVectors(hot=1000): 2,000 lookups (with LRU misses) took ${decodeMs.toFixed(2)} ms (${(decodeMs / 2000 * 1000).toFixed(1)} us/lookup)`);
}

function benchPersistentCsr(nodesCount = 10_000, edgesCount = 30_000): void {
  const dir = mkdtempSync(join(tmpdir(), "csr-bench-"));
  const dbPath = join(dir, "graph.db");
  const service = new MemoryService({ dbPath });
  try {
    const db = service.store.db;
    const ids = Array.from({ length: nodesCount }, (_, i) => `n-${i}`);
    const edges: MemoryEdge[] = Array.from({ length: edgesCount }, (_, i) => ({
      id: i + 1,
      from_id: ids[i % nodesCount],
      to_id: ids[(i * 7 + 13) % nodesCount],
      kind: "SUPPORTS",
      weight: 0.7,
      coactivation_count: 0,
    }));
    const rev = () => db.pragma("data_version", { simple: true }) as number;

    const snap1 = new GraphSnapshot(db);
    const t0 = process.hrtime.bigint();
    snap1.get(ids, edges, rev());
    const buildMs = Number(process.hrtime.bigint() - t0) / 1e6;

    const snap2 = new GraphSnapshot(db);
    const t1 = process.hrtime.bigint();
    snap2.get(ids, edges, rev());
    const loadMs = Number(process.hrtime.bigint() - t1) / 1e6;

    const extendedEdges = [
      ...edges,
      ...Array.from({ length: 100 }, (_, i) => ({
        id: edgesCount + i + 1,
        from_id: ids[i],
        to_id: ids[(i + 5) % nodesCount],
        kind: "CAUSED_BY" as const,
        weight: 0.8,
        coactivation_count: 0,
      })),
    ];
    const t2 = process.hrtime.bigint();
    snap2.get(ids, extendedEdges, rev());
    const extendMs = Number(process.hrtime.bigint() - t2) / 1e6;

    console.log(`\n=== Persistent GraphSnapshot CSR (nodes=${nodesCount.toLocaleString()}, edges=${edgesCount.toLocaleString()}) ===`);
    console.log(`  rebuild=${buildMs.toFixed(2)} ms (${snap1.status})  reload=${loadMs.toFixed(2)} ms (${snap2.status === "extended" ? "loaded" : snap2.status})  extend(+100 edges)=${extendMs.toFixed(2)} ms (${snap2.status})`);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

benchSize(10_000);
benchSize(50_000);
benchInt8AndTiered(10_000);
benchPersistentCsr(10_000, 30_000);
