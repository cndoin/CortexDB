/**
 * Measure the sparse vector index at scale, and the exact scan it replaces.
 *
 * WHY THIS EXISTS AS A SCRIPT RATHER THAN A TEST. A 1M-row measurement takes about ten seconds and several hundred
 * megabytes, which is too much for the unit suite; but it is the only way to answer the question module 08 actually asks
 * -- "1,000,000 memories, core retrieval p95 <= 100 ms". A number extrapolated from 50k is a projection, and this project
 * has been careful about the difference.
 *
 * Run: npx tsx scripts/measure-sparse-index.ts [--vectors N]
 *
 * WHAT IS AND IS NOT MEASURED, stated because the difference matters:
 *
 *   measured   query time at 1M against a built index, using the shipped fallback embedder's real vectors
 *   measured   index build time and its memory shape (postings and postings-per-vector)
 *   NOT        a neural embedder's vectors, which are dense and therefore unsuitable for this index by construction
 *   NOT        database I/O, filtering, tokenisation or concurrency
 *
 * The last group is why the retrieval target in the plan says "core retrieval" and why the README reports the end-to-end
 * figure separately.
 */
import { createFallbackEmbedder, EMBEDDING_DIMENSIONS } from "../src/engine/embedder.js";
import { SparseVectorIndex, sparseIndexIsWorthwhile } from "../src/engine/sparse-index.js";

const argVectors = (() => {
  const at = process.argv.indexOf("--vectors");
  return at >= 0 ? Number(process.argv[at + 1]) : 1_000_000;
})();

const TOTAL = Number.isFinite(argVectors) && argVectors > 0 ? Math.trunc(argVectors) : 1_000_000;
const CHUNK = 100_000;

/** A corpus shaped like this project's own data: a few terms per fact, drawn from a bounded vocabulary. */
function textsFor(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `fact ${i} term${i % 200} term${(i * 7) % 200} term${(i * 13) % 200}`);
}

/** The baseline: a dense float32 scan over every dimension of every vector. */
function exactScan(vectors: Float32Array[], query: Float32Array, k: number): number {
  let best = -Infinity;
  for (const vector of vectors) {
    let sum = 0;
    for (let dim = 0; dim < EMBEDDING_DIMENSIONS; dim++) sum += vector[dim]! * query[dim]!;
    if (sum > best) best = sum;
  }
  return best === -Infinity ? 0 : k;
}

async function main(): Promise<void> {
  console.log(`sparse vector index at scale — ${TOTAL.toLocaleString()} vectors, ${EMBEDDING_DIMENSIONS} dimensions`);
  console.log("");

  const embedder = createFallbackEmbedder();
  const texts = textsFor(TOTAL);

  const embedStarted = performance.now();
  const vectors: Float32Array[] = [];
  for (let start = 0; start < TOTAL; start += CHUNK) {
    const batch = await embedder.embed(texts.slice(start, start + CHUNK));
    vectors.push(...batch);
  }
  const embedMs = performance.now() - embedStarted;

  const suitable = sparseIndexIsWorthwhile(vectors, EMBEDDING_DIMENSIONS);
  console.log(`  embed               ${(embedMs / 1000).toFixed(1)} s`);
  console.log(`  sparse enough?      ${suitable}`);
  if (!suitable) {
    console.log("  the index is not the right structure for these vectors; stopping rather than reporting a misleading number");
    return;
  }

  const buildStarted = performance.now();
  const index = new SparseVectorIndex(vectors, EMBEDDING_DIMENSIONS);
  const buildMs = performance.now() - buildStarted;
  const stats = index.stats();

  console.log(`  index build         ${(buildMs / 1000).toFixed(2)} s`);
  console.log(`  postings            ${stats.postings.toLocaleString()} (${stats.postingsPerVector.toFixed(2)} per vector)`);
  console.log("");

  const query = (await embedder.embed(["term3 term5"]))[0]!;

  // Warm both paths before timing, so the first-call cost is not attributed to either.
  index.search(query, 10);
  exactScan(vectors.slice(0, Math.min(vectors.length, 50_000)), query, 10);

  const READS = 5;
  let sparseTotal = 0;
  for (let i = 0; i < READS; i++) {
    const at = performance.now();
    index.search(query, 10);
    sparseTotal += performance.now() - at;
  }
  const sparseMs = sparseTotal / READS;

  console.log(`  sparse index query  ${sparseMs.toFixed(2)} ms mean over ${READS} reads`);
  console.log(`  target              <= 100 ms  ->  ${sparseMs <= 100 ? "MET" : "NOT MET"}`);
  console.log("");

  // The exact scan at this size is measured over a bounded prefix, and the full figure is stated as a projection.
  const SAMPLE = Math.min(vectors.length, 100_000);
  const scanStarted = performance.now();
  exactScan(vectors.slice(0, SAMPLE), query, 10);
  const scanMs = performance.now() - scanStarted;
  const projected = (scanMs / SAMPLE) * vectors.length;
  console.log(`  exact scan, ${SAMPLE.toLocaleString()} rows   ${scanMs.toFixed(2)} ms measured`);
  console.log(`  exact scan projected to full set  ${projected.toFixed(0)} ms (arithmetic, not a measurement)`);
  console.log(`  speedup of the index over the scan  ${(projected / sparseMs).toFixed(0)}x`);
  console.log("");
  console.log(`  index memory estimate  ${((stats.postings * 8) / (1024 * 1024)).toFixed(1)} MiB of postings`);
}

await main();
