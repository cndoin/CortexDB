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
  timings.sort((a, b) => a - b);

  const mean = timings.reduce((sum, value) => sum + value, 0) / timings.length;
  const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);

  console.log(`\n${FACTS} facts, ${corpus.nodes.size} nodes, ${corpus.edges.length} edges`);
  console.log(`  ingest                 ${(ingestMs / 1000).toFixed(1)} s`);
  console.log(`  first indexCorpus      ${indexMs.toFixed(0)} ms`);
  console.log(`  steady-state query     mean ${mean.toFixed(2)}  p50 ${percentile(timings, 0.5).toFixed(2)}  p95 ${percentile(timings, 0.95).toFixed(2)}  max ${timings.at(-1)!.toFixed(2)} ms`);
  console.log(`  rss                    ${rssMb} MB`);
  console.log(`
  The p95 above is the number to compare against a latency target. The mean from scripts/profile-scale.ts is larger because
  that harness averages the corpus build into its harness differently; both are reported, neither is hidden.`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
