/**
 * Why the Cauchy-Schwarz prefilter skipped nothing, and whether any safe version can.
 *
 * The bound from scripts/bound-prefilter.ts is CORRECT (6/6 identical) but useless (0 of 42,590 candidates skipped), because
 * the term |q_P| / |q| is a fixed penalty for the whole query: 37 of 43 query terms are pruned, and they carry most of the
 * query's norm, so the bound sits near 1 and never falls under a threshold that is itself near 1.
 *
 * That bound throws away all the structure in the pruned terms. A tighter bound uses Cauchy-Schwarz PER TERM:
 *
 *   dot_P = sum over pruned terms i of q_i * v_i
 *         <= |q_P| * |v restricted to pruned terms|      (still coarse -- same as before)
 *
 * The real tightening is to bound |v_P| using what a candidate DOES contain. Any term in v that is not a kept term is either
 * pruned or absent from the query. So |v_P|^2 = |v|^2 - |v_K|^2, which is computable from the kept terms plus the norm. That
 * substitution gives:
 *
 *   sim <= (dot_K + |q_P| * sqrt(|v|^2 - |v_K|^2)) / (|q| * |v|)
 *
 * and unlike the first bound this one DISCRIMINATES: a candidate whose kept-term mass already accounts for most of its norm
 * contributes almost nothing from the pruned terms, so its bound is close to its true score.
 *
 * This measures that bound's skip rate and, as always, whether the answer changes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);
const LIMIT = 24;

type Bound = { id: string; bound: number; vector: any };

const dir = mkdtempSync(join(tmpdir(), `tight-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

const rank = (rows: { id: string; score: number }[]) =>
  rows
    .slice()
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)))
    .slice(0, LIMIT)
    .map((r) => r.id);

try {
  service.refresh(NOW);
  service.bulkLoad(
    Array.from({ length: FACTS }, (_, i) => ({
      id: `fact_${i}`,
      content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential for cluster ${i % 53}`,
      source: "USER_STATED" as const,
      is_guardrail: false,
      session_id: `s${i % 7}`,
      topic: "ops",
      valid_from: "2025-01-01T00:00:00.000Z",
    })) as never,
  );
  for (let i = 0; i < 5; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });

  const corpus: any = (service as any).indexed;
  const cutoff = corpus.nodes.size * 0.05;

  const queries = [
    `the billing timeout for service ${Math.floor(FACTS / 3)}`,
    `retry policy exponential cluster ${Math.floor(FACTS / 5)}`,
    `billing timeout service ${Math.floor(FACTS / 7)} milliseconds`,
    `which service has timeout ${Math.floor(FACTS / 11)}`,
    `cluster ${Math.floor(FACTS / 13)} retry`,
  ];

  let identical = 0;
  let skippedTotal = 0;
  let candidateTotal = 0;
  let scoredTotal = 0;

  for (const query of queries) {
    const q = weigh(buildTermCounts(query), corpus.idf);
    const kept = new Map<string, number>();
    let prunedSquares = 0;
    const candidateIds = new Set<string>();
    for (const [term, value] of q.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) {
        prunedSquares += value * value;
        continue;
      }
      kept.set(term, value);
      for (const id of posting) candidateIds.add(id);
    }
    const qNorm = q.norm;
    const prunedNorm = Math.sqrt(prunedSquares);
    if (qNorm === 0) continue;

    // Ground truth.
    const exact: { id: string; score: number }[] = [];
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      const similarity = cosine(q, vector);
      if (similarity > 0) exact.push({ id, score: similarity });
    }
    const truth = rank(exact);

    // Tighter bound: dot_P <= |q_P| * sqrt(|v|^2 - |v_K|^2)
    const bounds: Bound[] = [];
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector || vector.norm === 0) continue;
      let dotKept = 0;
      let keptSquares = 0;
      for (const [term, value] of kept) {
        const other = vector.terms.get(term);
        if (other === undefined) continue;
        dotKept += value * other;
        keptSquares += other * other;
      }
      const residual = Math.max(0, vector.norm * vector.norm - keptSquares);
      const bound = Math.max(0, Math.min(1, (dotKept + prunedNorm * Math.sqrt(residual)) / (qNorm * vector.norm)));
      bounds.push({ id, bound, vector });
    }
    bounds.sort((a, b) => (b.bound !== a.bound ? b.bound - a.bound : a.id.localeCompare(b.id)));

    // Bootstrap a threshold from the best bounds, then prune.
    const SAMPLE = Math.max(LIMIT * 4, 96);
    const kept_: { id: string; score: number }[] = [];
    let scored = 0;
    for (const row of bounds.slice(0, SAMPLE)) {
      const similarity = cosine(q, row.vector);
      scored++;
      if (similarity > 0) kept_.push({ id: row.id, score: similarity });
    }
    kept_.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    const threshold = kept_.length >= LIMIT ? kept_[LIMIT - 1]!.score : 0;

    let skipped = 0;
    for (const row of bounds.slice(SAMPLE)) {
      if (row.bound < threshold) {
        skipped++;
        continue;
      }
      const similarity = cosine(q, row.vector);
      scored++;
      if (similarity > 0) kept_.push({ id: row.id, score: similarity });
    }

    const same = rank(kept_).join(",") === truth.join(",");
    if (same) identical++;
    skippedTotal += skipped;
    candidateTotal += bounds.length;
    scoredTotal += scored;
    console.log(
      `  "${query.slice(0, 38).padEnd(38)}" cand ${String(bounds.length).padStart(6)} skip ${String(skipped).padStart(6)} (${((skipped / bounds.length) * 100).toFixed(1)}%) thr ${threshold.toFixed(3)} identical=${same}`,
    );
  }

  console.log(`\nidentical top-${LIMIT}: ${identical}/${queries.length}`);
  console.log(`skipped ${skippedTotal}/${candidateTotal} (${((skippedTotal / candidateTotal) * 100).toFixed(1)}%)`);
  console.log(`exact cosines ${scoredTotal} instead of ${candidateTotal} (${(candidateTotal / scoredTotal).toFixed(2)}x fewer)`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
