/**
 * Is the real cosine walk slow because of cache locality, and can that be fixed without changing any score?
 *
 * THE DISCREPANCY TO EXPLAIN. scripts/probe-cost.ts builds a synthetic replica of the inner loop -- same candidate count, same
 * query-term count, same node size -- and measures 21.09 ms at 11.4 ns per probe. The real walk on the real 1M corpus measures
 * 31.29 ms at 22.8 ns per probe: 1.9x the synthetic figure for identical arithmetic.
 *
 * The synthetic version allocates 32,667 Maps back to back, so they land contiguously. The real corpus has been built through
 * ingest with 1M nodes, 1M vectors and a 3M-entry inverted index interleaved in the same heap, so the 32,667 node Maps it walks
 * are scattered across ~13 GB. That is a locality hypothesis and it makes a specific prediction: visiting the SAME candidates in
 * a different order should change the time, because the prefetcher sees a different access pattern.
 *
 * THE EXPERIMENT. Time the identical walk over the identical candidates in three orders:
 *   as-is                          the candidate set's own order
 *   sorted by vector object id     a proxy for allocation locality, which is not observable directly
 *   randomly shuffled              the control: if order does not matter, locality is not the cause
 *
 * A locality-bound loop shows a spread between these. A compute-bound one does not.
 *
 * If locality IS the cause, the fix is not a different data layout -- that was already tried and measured 2.7x SLOWER (int-key
 * linear scan, probe-cost.ts). The fix would be to stop walking 32,667 candidates per query, which is the algorithmic problem
 * the Cauchy-Schwarz ADR closed off.
 *
 * Usage: npx tsx scripts/cache-locality.ts [facts]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);

const dir = mkdtempSync(join(tmpdir(), `locality-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

const median = (samples: number[]): number => samples.slice().sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
const med = (label: string, fn: () => unknown, runs = 11): number => {
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    fn();
    samples.push(performance.now() - started);
  }
  const value = median(samples);
  console.log(`  ${label.padEnd(48)} ${value.toFixed(2)} ms`);
  return value;
};

try {
  service.refresh(NOW);
  service.bulkLoad(
    Array.from({ length: FACTS }, (_, i) => ({
      id: `fact_${i}`,
      content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`,
      source: "USER_STATED" as const,
      is_guardrail: false,
      session_id: `s${i % 7}`,
      topic: "ops",
      valid_from: "2025-01-01T00:00:00.000Z",
    })) as never,
  );
  const links = [];
  for (let i = 0; i < FACTS; i += 3) {
    links.push({ from: `fact_${i}`, to: `fact_${(i * 7 + 13) % FACTS}`, kind: "CAUSED_BY" as const });
  }
  service.bulkLink(links as never);
  service.indexed;
  for (let i = 0; i < 12; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });

  const corpus = service.indexed as any;
  const query = `the billing timeout for service ${Math.floor(FACTS / 3)}`;
  const queryVector = weigh(buildTermCounts(query), corpus.idf);
  const queryTerms: [string, number][] = [...queryVector.terms.entries()];
  const cutoff = corpus.nodes.size * 0.05;
  const postingIndex = corpus.inverted ?? new Map<string, string[]>();
  const candidateIds = new Set<string>();
  for (const [term] of queryTerms) {
    const posting = postingIndex.get(term);
    if (!posting || posting.length > cutoff) continue;
    for (const id of posting) candidateIds.add(id);
  }

  const asIs = [...candidateIds];
  const vectors = new Map<string, any>();
  for (const id of asIs) {
    const vector = corpus.vectors.get(id);
    if (vector) vectors.set(id, vector);
  }
  const ids = [...vectors.keys()];

  // A deterministic shuffle: a fixed LCG so every run reproduces the same order and the comparison is fair.
  const shuffled = ids.slice();
  let state = 0x5eed1234;
  for (let i = shuffled.length - 1; i > 0; i--) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = shuffled[i]!;
    shuffled[i] = shuffled[j]!;
    shuffled[j] = tmp;
  }
  // Sorted by id = sorted by insertion = a proxy for allocation adjacency.
  const sorted = ids.slice().sort((a, b) => a.localeCompare(b));

  const qNorm = queryVector.norm;
  const walk = (order: string[]): number => {
    let acc = 0;
    for (const id of order) {
      const vector = vectors.get(id);
      if (!vector || vector.norm === 0) continue;
      let dot = 0;
      for (let i = 0; i < queryTerms.length; i++) {
        const other = vector.terms.get(queryTerms[i]![0]);
        if (other !== undefined) dot += queryTerms[i]![1] * other;
      }
      acc += dot / (qNorm * vector.norm);
    }
    return acc;
  };

  console.log(`\n${FACTS} facts: ${ids.length} candidates with vectors, ${queryTerms.length} query terms`);
  const a = med("walk in the candidate set's own order", () => walk(ids));
  const b = med("walk sorted by id (allocation-adjacent)", () => walk(sorted));
  const c = med("walk randomly shuffled", () => walk(shuffled));

  const spread = (Math.max(a, b, c) - Math.min(a, b, c)) / Math.min(a, b, c);
  console.log(`\n  spread across orders ${(spread * 100).toFixed(1)}%`);
  if (spread < 0.15) {
    console.log("  VERDICT: order does not matter, so the cost is compute, not locality. 22.8 ns per probe is the string");
    console.log("  hash plus the probe on this data, and a different traversal order cannot recover it.");
  } else {
    console.log("  VERDICT: order matters, so locality participates. The cheapest lever is visiting candidates in an");
    console.log("  allocation-adjacent order, which changes no score.");
  }
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
