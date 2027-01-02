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
// Like the IVF cache, native graphs depend on the embedding dimension as well
// as the immutable snapshot identity. A differently sized query can otherwise
// be interpreted by the native API as several queries into the first graph.
const indexes = new WeakMap<Embeddings, Map<number, { index: NativeIndex; ids: string[] }>>();
const require = createRequire(import.meta.url);
let addon: Native | null | undefined;

/** For small collections a bounded exact scan is cheaper and cannot lose an
 * eligible neighbour due to stochastic native graph construction. */
export const HNSW_EXACT_MAX = 512;

/** The pinned USearch 2.26.5 native index is known to terminate Intel macOS
 * processes in native HNSW tests (SIGSEGV). Never load that binding there:
 * catch cannot contain a native signal. The existing exact scoped search is
 * the non-lossy fallback until a replacement passes the Intel native suite. */
export function supportsNativeHnsw(platform: string = process.platform, arch: string = process.arch): boolean {
  return !(platform === "darwin" && arch === "x64");
}

export function searchHnsw(
  vectors: Embeddings, query: Float32Array, eligible: (id: string) => boolean, limit: number,
): { id: string; score: number }[] | undefined {
  // Undefined is the documented signal that the caller must run exact search.
  if (!supportsNativeHnsw() || vectors.size <= HNSW_EXACT_MAX) return;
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
    // A single small batch built by competing inserters can produce a poor
    // graph on clustered data. Keep its insertion order, without serializing
    // the build of larger snapshots. Queries still use one thread.
    const threads = vectors.size <= batch ? 1 : 0;
    const buffer = new Float32Array(query.length * batch);
    const keys = new BigUint64Array(batch);
    let used = 0;
    const flush = () => {
      index.add(keys.subarray(0, used), buffer.subarray(0, used * query.length), threads);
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
