/**
 * Break one 1M query into its phases, on the same corpus scripts/profile-scale.ts builds.
 *
 * WHY THIS FILE EXISTS. Two earlier rounds optimised buildSeedVector's Map lookups and moved nothing. The
 * CPU profile says buildSeedVector IS the dominant part of retrieve (7.3 s of 9.9 s), so the cost is real and
 * my model of WHERE inside it was wrong. This measures the phases directly instead of reasoning about them.
 *
 * The corpus content matters and earlier attempts got this wrong: profile-scale.ts uses a long sentence per fact,
 * while my ad-hoc scripts used a short one. Term counts, candidate-set size and posting lengths all differ, so numbers
 * from the two are not comparable. This uses profile-scale's text verbatim.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, buildTransitions, solve } from "../src/engine/tc-synppr.js";
import { buildTermCounts, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 1_000_000);
const text = (i: number) => `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential`;

const dir = mkdtempSync(join(tmpdir(), `phases-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

/** Mean of a phase, warm, with the JIT already happy. */
function time(label: string, fn: () => unknown, runs = 8): number {
  for (let i = 0; i < 3; i++) fn();
  const started = performance.now();
  for (let i = 0; i < runs; i++) fn();
  const mean = (performance.now() - started) / runs;
  console.log(`  ${label.padEnd(46)} ${mean.toFixed(2)} ms`);
  return mean;
}

try {
  service.refresh(NOW);
  const facts = Array.from({ length: FACTS }, (_, i) => ({
    id: `fact_${i}`,
    content: text(i),
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 7}`,
    topic: "ops",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
  service.bulkLoad(facts as never);
  const links = [];
  for (let i = 0; i < FACTS; i += 3) {
    links.push({ from: `fact_${i}`, to: `fact_${(i * 7 + 13) % FACTS}`, kind: "CAUSED_BY" as const });
  }
  service.bulkLink(links as never);

  const query = `the billing timeout for service ${Math.floor(FACTS / 3)}`;
  for (let i = 0; i < 5; i++) service.query(query, { topK: 10, now: NOW });

  const corpus: any = (service as any).indexed;
  const config: any = { ...(service as any).config, now: NOW };
  const nodeIds = [...corpus.nodes.keys()];

  console.log(`\n${FACTS} facts, ${corpus.nodes.size} nodes, ${corpus.inverted.size} inverted terms`);
  console.log(`query: "${query}"\n`);

  const total = time("service.query (warm)", () => service.query(query, { topK: 10, now: NOW }));

  console.log("");
  // Phase 1: the query vector. Captured before timing, because `time` returns a duration, not the value.
  const queryWeights = weigh(buildTermCounts(query), corpus.idf);
  const weighMs = time("weigh(buildTermCounts(query))", () => weigh(buildTermCounts(query), corpus.idf));

  // Phase 2: the seed.
  const seed = buildSeedVector(corpus, query, config);
  const seedMs = time("buildSeedVector", () => buildSeedVector(corpus, query, config));

  // Phase 3: transitions.
  const plan = buildTransitions(corpus, config, seed);
  const planMs = time("buildTransitions", () => buildTransitions(corpus, config, seed));

  // Phase 4: the solve.
  // WARM: `plan` is reused, so csrFor hits its (plan, nodeIds) cache. This is the query path.
  const solveMs = time("solve (plan reused; CSR cached)", () => solve(plan, seed, nodeIds, config));
  time("solve maxIterations=1 (CSR cached)", () => solve(plan, seed, nodeIds, { ...config, maxIterations: 1 }));
  time("solve tolerance=1 (no early exit)", () => solve(plan, seed, nodeIds, { ...config, tolerance: 0 }));
  // The CSR is cached on (plan, nodeIds); a fresh plan defeats it, so this separates build from iterate.
  // COLD, for contrast and as a warning: a fresh plan each rep defeats csrCache, so this number is the CSR rebuild, not the
  // solve. An earlier version of this script measured only this and made solve look like half the query cost.
  const freshPlan = () => buildTransitions(corpus, config, seed);
  time("solve with a FRESH plan (CSR rebuilt -- NOT the query path)", () => solve(freshPlan(), seed, nodeIds, config));

  console.log("");
  console.log(`  phases sum ${(weighMs + seedMs + planMs + solveMs).toFixed(2)} ms against a ${total.toFixed(2)} ms query`);
  console.log(`  seed is ${((seedMs / total) * 100).toFixed(1)}% of the query`);
  console.log(`  seed size ${seed.size}, inverted terms ${corpus.inverted.size}`);

  // How many candidates does the seed actually touch, and how many nodes carry the query's words?
  const cutoff = corpus.nodes.size * 0.05;
  let touched = 0;
  for (const term of queryWeights.terms.keys()) {
    const posting = corpus.inverted.get(term);
    if (posting && posting.length <= cutoff) touched += posting.length;
  }
  // The PRUNED candidate set: what buildSeedVector's loop actually iterates.
  const candidateIds = new Set<string>();
  for (const term of queryWeights.terms.keys()) {
    const posting = corpus.inverted.get(term);
    if (!posting) continue;
    if (posting.length > cutoff) continue;
    for (const id of posting) candidateIds.add(id);
  }
  console.log(`  query terms ${queryWeights.terms.size}, raw posting total ${touched}, cutoff ${Math.round(cutoff)}`);
  console.log(`  PRUNED candidate set ${candidateIds.size}`);
  let kept = 0;
  for (const entry of candidateIds) {
    const node = corpus.nodes.get(entry);
    if (!node) continue;
    const vector = corpus.vectors.get(entry);
    if (!vector) continue;
    kept++;
  }
  console.log(`  candidates with a node and a vector ${kept}`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
