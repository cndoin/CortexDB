/**
 * The honest 1M steady-state measurement, with ingest and the first corpus build reported separately.
 *
 * WHY THIS EXISTS. scripts/phase-1m.ts builds a fresh TransitionPlan per rep, which misses the csrCache keyed on plan
 * identity, so the `solve` phase it prints is dominated by CSR rebuild rather than by solving -- and that misled three rounds
 * of optimisation. The CPU profile puts solve's self time at 0.4% of the run.
 *
 * This separates the three costs that were being conflated:
 *   ingest            bulkLoad + bulkLink
 *   first index       the one-off indexCorpus (58.6 s at 1M), paid on first access
 *   steady-state query  what a long-running process actually sees per query
 *
 * See docs/decisions/steady-state-not-cold.md.
 *
 * Usage: npx tsx scripts/steady-state-1m.ts [facts] [queries]
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const QUERIES = Number(process.argv[3] ?? 60);

const dir = mkdtempSync(join(tmpdir(), `steady-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!;

try {
  service.refresh(NOW);

  const ingestStart = performance.now();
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
  const ingestMs = performance.now() - ingestStart;

  // The first access pays indexCorpus in full. Timing it separately is the whole point: it is not a query cost.
  const indexStart = performance.now();
  const corpus = service.indexed;
  const indexMs = performance.now() - indexStart;

  // Warm-up: JIT and the lazy inverted index.
  for (let i = 0; i < 10; i++) service.query(`billing timeout service ${i}`, { topK: 10, now: NOW });

  const timings: number[] = [];
  for (let i = 0; i < QUERIES; i++) {
    const started = performance.now();
    service.query(`the billing timeout for service ${(i * 37) % FACTS}`, { topK: 10, now: NOW });
    timings.push(performance.now() - started);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  const median = percentile(sorted, 0.5);

  // GC CONTAMINATION IS DETECTED, NOT DISCARDED.
  //
  // A run of this harness once reported p95 1085.94 ms against a median of 107.81, while a re-run of the same tree showed no
  // sample above 125 ms and 0 of 60 over 200 ms. The tail was a major GC inside the measurement process -- this harness builds
  // a corpus, indexes it and queries it all in one heap of ~12 GB -- not a property of the query path.
  //
  // The honest response is to report the distribution AND the contamination, never to drop the slow samples and publish the
  // remaining p95. Omitting outliers because they are inconvenient is how a number stops meaning anything.
  const outliers = timings.filter((value) => value > median * 2).length;
  const contaminated = outliers > 0;

  const mean = timings.reduce((sum, value) => sum + value, 0) / timings.length;
  const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);

  console.log(`\n${FACTS} facts, ${corpus.nodes.size} nodes, ${corpus.edges.length} edges`);
  console.log(`  ingest                 ${(ingestMs / 1000).toFixed(1)} s`);
  console.log(`  first indexCorpus      ${indexMs.toFixed(0)} ms`);
  console.log(`  steady-state query     median ${median.toFixed(2)}  p95 ${percentile(sorted, 0.95).toFixed(2)}  max ${sorted.at(-1)!.toFixed(2)}  mean ${mean.toFixed(2)} ms`);
  console.log(`  rss                    ${rssMb} MB`);
  if (contaminated) {
    console.log(`
  CONTAMINATED: ${outliers} of ${QUERIES} samples exceeded twice the median, which in this harness means a major GC in the
  same ~12 GB heap that just built and indexed the corpus. The p95 above is therefore a GC figure, not a query figure. Re-run
  before quoting it; the median is the stable statistic here. Samples were NOT dropped -- dropping them is how a number stops
  meaning anything.`);
  } else {
    console.log(`
  Clean run: no sample exceeded twice the median, so the distribution above is the query path.`);
  }
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
