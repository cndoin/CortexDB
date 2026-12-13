import { cosineSimilarity, normalizeVector } from "./embedder.js";
import { searchHnsw } from "./hnsw-index.js";

export const DENSE_INDEX_MODES = ["exact", "ivf", "ivf-pq", "hnsw"] as const;
export type DenseIndexMode = typeof DENSE_INDEX_MODES[number];
type ApproximateMode = Exclude<DenseIndexMode, "exact">;
type IvfMode = Exclude<ApproximateMode, "hnsw">;
type Vector = Float32Array;
type Hit = { id: string; score: number };

function distance(a: Vector, b: Vector, offset = 0): number {
  let sum = 0;
  for (let i = 0; i < b.length; i++) {
    const delta = a[offset + i] - b[i];
    sum += delta * delta;
  }
  return sum;
}

function nearest(vector: Vector, centers: Vector[], offset = 0): number {
  let best = 0;
  let cost = Infinity;
  for (let i = 0; i < centers.length; i++) {
    const candidate = distance(vector, centers[i], offset);
    if (candidate < cost) {
      best = i;
      cost = candidate;
    }
  }
  return best;
}

function train(sample: Vector[], count: number, offset: number, width: number, normalize = false): Vector[] {
  let centers = Array.from({ length: count }, (_, i) => {
    const c = sample[Math.floor((i + 0.5) * sample.length / count)].slice(offset, offset + width);
    return normalize ? normalizeVector(c) : c;
  });
  for (let step = 0; step < 8; step++) {
    const sums = centers.map(() => new Float32Array(width));
    const sizes = new Uint32Array(count);
    for (const vector of sample) {
      const selected = nearest(vector, centers, offset);
      sizes[selected]++;
      const sum = sums[selected];
      for (let i = 0; i < width; i++) sum[i] += vector[offset + i];
    }
    centers = sums.map((sum, index) => {
      const size = sizes[index];
      if (!size) return centers[index];
      for (let i = 0; i < width; i++) sum[i] /= size;
      return normalize ? normalizeVector(sum) : sum;
    });
  }
  return centers;
}

class DenseIndex {
  private readonly ids: string[];
  private readonly centers: Vector[];
  private readonly buckets: number[][];
  private readonly parts: { offset: number; centers: Vector[] }[] = [];
  private readonly codes?: Uint8Array;

  constructor(private readonly vectors: ReadonlyMap<string, Vector>, dimensions: number, mode: IvfMode) {
    this.ids = [];
    for (const [id, vector] of vectors) {
      if (vector.length === dimensions) this.ids.push(id);
    }
    const size = Math.min(this.ids.length, 1024);
    const sample = Array.from({ length: size }, (_, i) =>
      normalizeVector(vectors.get(this.ids[Math.floor((i + 0.5) * this.ids.length / size)])!.slice()),
    );
    const numCenters = Math.min(48, Math.max(1, Math.ceil(Math.sqrt(size))));
    this.centers = size ? train(sample, numCenters, 0, dimensions, true) : [];
    this.buckets = this.centers.map(() => []);
    for (let i = 0; i < this.ids.length; i++) {
      this.buckets[nearest(normalizeVector(vectors.get(this.ids[i])!.slice()), this.centers)].push(i);
    }

    if (mode !== "ivf-pq" || !size) return;
    const subDim = Math.min(8, dimensions);
    const pqSample = sample.slice(0, Math.min(sample.length, 512));
    for (let offset = 0; offset < dimensions; offset += subDim) {
      const width = Math.min(subDim, dimensions - offset);
      this.parts.push({ offset, centers: train(pqSample, Math.min(16, pqSample.length), offset, width) });
    }
    const codes = this.codes = new Uint8Array(this.ids.length * this.parts.length);
    for (let row = 0; row < this.ids.length; row++) {
      const vector = normalizeVector(vectors.get(this.ids[row])!.slice());
      for (const [part, { centers, offset }] of this.parts.entries()) {
        codes[row * this.parts.length + part] = nearest(vector, centers, offset);
      }
    }
  }

  search(query: Vector, eligible: (id: string) => boolean, limit: number): Hit[] {
    const target = Math.max(limit * 8, 128);
    const minProbes = Math.min(this.centers.length, Math.max(8, Math.ceil(this.centers.length * 0.35)));
    const unit = normalizeVector(query.slice());
    const probes = this.centers.map((center, index) => ({ index, score: distance(unit, center) }))
      .sort((a, b) => a.score - b.score || a.index - b.index);
    const rows: number[] = [];
    let scanned = 0;
    for (const { index } of probes) {
      for (const row of this.buckets[index]) {
        if (eligible(this.ids[row])) rows.push(row);
      }
      scanned++;
      if (rows.length >= target && scanned >= minProbes) break;
    }

    let candidates = rows;
    const pqPool = Math.max(target * 4, 512);
    if (this.codes && rows.length > pqPool) {
      const codes = this.codes;
      const tables = this.parts.map(({ offset, centers }) =>
        centers.map((center) => distance(unit, center, offset)),
      );
      candidates = rows.map((row) => ({
        row,
        score: tables.reduce((sum, table, part) => sum + table[codes[row * tables.length + part]], 0),
      })).sort((a, b) => a.score - b.score || a.row - b.row).slice(0, pqPool).map(({ row }) => row);
    }
    return candidates.map((row) => {
      const id = this.ids[row];
      return { id, score: cosineSimilarity(query, this.vectors.get(id)!) };
    });
  }
}

const indexes = new WeakMap<ReadonlyMap<string, Vector>, Map<string, DenseIndex>>();

export function searchApproximate(
  mode: ApproximateMode,
  vectors: ReadonlyMap<string, Vector>,
  query: Vector,
  eligible: (id: string) => boolean,
  limit: number,
): Hit[] | undefined {
  if (mode === "hnsw") return searchHnsw(vectors, query, eligible, limit);
  let byMode = indexes.get(vectors);
  if (!byMode) indexes.set(vectors, byMode = new Map());
  const key = `${mode}:${query.length}`;
  let index = byMode.get(key);
  if (!index) {
    index = new DenseIndex(vectors, query.length, mode);
    byMode.set(key, index);
  }
  return index.search(query, eligible, limit);
}
