import { createRequire } from "node:module";
import { cosineSimilarity } from "./embedder.js";

interface NativeIndex {
  add(keys: BigUint64Array, vectors: Float32Array, threads: number): void;
  search(query: Float32Array, limit: number, threads: number): { keys: BigUint64Array };
}

type Native = { Index: new (options: {
  dimensions: number; metric: "cos"; quantization: "f32";
  connectivity: number; expansion_add?: number; expansion_search?: number;
}) => NativeIndex };

type Embeddings = ReadonlyMap<string, Float32Array>;
type Snapshot = { index: NativeIndex; ids: string[] };
const indexes = new WeakMap<Embeddings, Map<number, Snapshot>>();
// Selectivity-aware exact fallback: no ANN construction or approximation is needed
// when the eligible set is small. This is a bounded candidate scan, not ACORN traversal.
const EXACT_SCOPE_LIMIT = 512;
const require = createRequire(import.meta.url);
let addon: Native | null | undefined;

export function searchHnsw(
  vectors: Embeddings, query: Float32Array, eligible: (id: string) => boolean, limit: number,
): { id: string; score: number }[] | undefined {
  // Iterate keys first so cold vectors are decoded only for eligible IDs. Stop
  // counting as soon as the exact-path budget is exceeded.
  const scoped: { id: string; vector: Float32Array }[] = [];
  let largeScope = false;
  for (const id of vectors.keys()) {
    if (!eligible(id)) continue;
    const vector = vectors.get(id)!;
    if (vector.length !== query.length) continue;
    if (scoped.length === EXACT_SCOPE_LIMIT) {
      largeScope = true;
      break;
    }
    scoped.push({ id, vector });
  }
  // Broad scopes must not pay for 512 discarded cosine calculations.
  if (!largeScope) return scoped.map(({ id, vector }) => ({ id, score: cosineSimilarity(query, vector) }));

  if (addon === undefined) {
    try {
      addon = require("usearch") as Native;
    } catch {
      addon = null;
    }
  }
  if (!addon || limit > 512) return;
  let byDimension = indexes.get(vectors);
  if (!byDimension) indexes.set(vectors, byDimension = new Map());
  let snapshot = byDimension.get(query.length);
  if (!snapshot) {
    const index = new addon.Index({
      dimensions: query.length,
      metric: "cos",
      quantization: "f32",
      connectivity: 24,
      expansion_add: 128,
      expansion_search: 128,
    });
    const ids: string[] = [];
    const batch = 1024;
    const buffer = new Float32Array(query.length * batch);
    const keys = new BigUint64Array(batch);
    let used = 0;
    const flush = () => {
      index.add(keys.subarray(0, used), buffer.subarray(0, used * query.length), 0);
      used = 0;
    };
    for (const [id, vector] of vectors) {
      if (vector.length !== query.length) continue;
      ids.push(id);
      keys[used] = BigInt(ids.length);
      buffer.set(vector, used * query.length);
      if (++used === batch) flush();
    }
    if (used) flush();
    byDimension.set(query.length, snapshot = { index, ids });
  }
  const target = Math.max(64, 4 * limit);
  const max = Math.min(2048, snapshot.ids.length);
  if (!max) return [];

  for (let window = Math.min(target, max); ; window = Math.min(window * 2, max)) {
    const hits = [];
    for (const key of snapshot.index.search(query, window, 1).keys) {
      const id = snapshot.ids[Number(key) - 1];
      if (id !== undefined && eligible(id)) hits.push({ id, score: cosineSimilarity(query, vectors.get(id)!) });
    }
    if (hits.length >= target) return hits;
    // Returning fewer hits solely because filters rejected neighbours can hide matches.
    // Use the exact scoped path when widening could not supply the candidate pool.
    if (window === max) return;
  }
}
