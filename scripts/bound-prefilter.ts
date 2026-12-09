/**
 * A provably safe candidate prefilter: can a Cauchy-Schwarz bound on the pruned terms skip candidates without changing the
 * top-24 seed set?
 *
 * WHY THIS AND NOT PRUNING. The ADR `candidate-cutoff-not-for-scoring` records that scoring with only the kept terms is 2.27x
 * faster and changes the answer in 5 of 5 queries, because 1.2% of the dot product decides the ranking. So the cheap partial
 * score cannot be USED as the score. It can, however, be used as a BOUND.
 *
 * THE BOUND. For a candidate with vector v and query vector q, split each at the cutoff:
 *   dot  = dot_K + dot_P        (K = kept terms, P = pruned terms)
 *   dot_P <= |q_P| * |v_P|                       (Cauchy-Schwarz)
 *         <= |q_P| * |v|                          (|v_P| <= |v|)
 * so
 *   sim  = dot / (|q| * |v|) <= dot_K / (|q| * |v|) + |q_P| / |q|
 *
 * The left term needs only the KEPT terms; the right term is a constant for the query. Both are exact upper bounds, so a
 * candidate whose bound falls below the 24th best score CANNOT enter the seed set and can be skipped without changing the
 * answer -- not approximately, exactly.
 *
 * The threshold is bootstrapped: cheap scores are lower bounds on true scores (all terms are non-negative), so scoring the
 * top cheap candidates exactly gives a valid threshold to prune the rest against.
 *
 * This measures three things: whether the bound is tight enough to eliminate candidates, how much time that saves, and --
 * the only one that matters -- whether the top-24 set is identical.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);
const LIMIT = 24;

const dir = mkdtempSync(join(tmpdir(), `bound-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

type Row = { id: string; score: number };

const rank = (rows: Row[]): string[] =>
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
    `the billing timeout for service ${Math.floor(FACTS / 2)}`,
  ];

  let identical = 0;
  let totalSkipped = 0;
  let totalCandidates = 0;
  let totalScoredExactly = 0;

  for (const query of queries) {
    const q = weigh(buildTermCounts(query), corpus.idf);

    const candidateIds = new Set<string>();
    const kept = new Map<string, number>();
    let keptSquares = 0;
    let prunedSquares = 0;
    for (const [term, value] of q.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) {
        prunedSquares += value * value;
        continue;
      }
      kept.set(term, value);
      keptSquares += value * value;
      for (const id of posting) candidateIds.add(id);
    }
    const prunedNorm = Math.sqrt(prunedSquares);
    const qNorm = q.norm;
    if (qNorm === 0) continue;

    // ---- ground truth: exact score for every candidate
    const exact: Row[] = [];
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector) continue;
      const similarity = cosine(q, vector);
      if (similarity <= 0) continue;
      exact.push({ id, score: similarity });
    }
    const truth = rank(exact);

    // ---- bounded algorithm
    // Cheap pass: dot over kept terms only, a LOWER bound on the true similarity.
    const cheap: { id: string; lower: number; vector: any }[] = [];
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector || vector.norm === 0) continue;
      let dot = 0;
      for (const [term, value] of kept) {
        const other = vector.terms.get(term);
        if (other !== undefined) dot += value * other;
      }
      cheap.push({ id, lower: Math.max(0, Math.min(1, dot / (qNorm * vector.norm))), vector });
    }
    cheap.sort((a, b) => (b.lower !== a.lower ? b.lower - a.lower : a.id.localeCompare(b.id)));

    // Bootstrap the threshold by scoring the best cheap candidates exactly.
    const SEED_SAMPLE = Math.max(LIMIT * 4, 96);
    const sampled = cheap.slice(0, SEED_SAMPLE);
    const sampledExact: Row[] = [];
    let scoredExactly = 0;
    for (const row of sampled) {
      const similarity = cosine(q, row.vector);
      scoredExactly++;
      if (similarity > 0) sampledExact.push({ id: row.id, score: similarity });
    }
    if (sampledExact.length < LIMIT) {
      // Not enough to form a threshold: fall back to scoring everything, which is always correct.
      for (const row of cheap.slice(SEED_SAMPLE)) {
        const similarity = cosine(q, row.vector);
        scoredExactly++;
        if (similarity > 0) sampledExact.push({ id: row.id, score: similarity });
      }
      const same = rank(sampledExact).join(",") === truth.join(",");
      if (same) identical++;
      totalCandidates += candidateIds.size;
      totalScoredExactly += scoredExactly;
      console.log(`  "${query.slice(0, 40)}": fallback to full scoring, identical=${same}`);
      continue;
    }
    sampledExact.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)));
    const threshold = sampledExact[LIMIT - 1]!.score;
    const exactRows = sampledExact.slice();

    // Prune the rest by the bound; anything that cannot beat the threshold is skipped.
    let skipped = 0;
    for (const row of cheap.slice(SEED_SAMPLE)) {
      const vector = row.vector;
      let dotKept = 0;
      for (const [term, value] of kept) {
        const other = vector.terms.get(term);
        if (other !== undefined) dotKept += value * other;
      }
      const bound = Math.max(0, Math.min(1, dotKept / (qNorm * vector.norm) + prunedNorm / qNorm));
      if (bound < threshold) {
        skipped++;
        continue;
      }
      const similarity = cosine(q, vector);
      scoredExactly++;
      if (similarity > 0) exactRows.push({ id: row.id, score: similarity });
    }

    const bounded = rank(exactRows);
    const same = bounded.join(",") === truth.join(",");
    if (same) identical++;
    else {
      const setA = new Set(truth);
      const setB = new Set(bounded);
      console.log(`  DIFF "${query.slice(0, 40)}": lost ${truth.filter((x) => !setB.has(x)).length}, gained ${bounded.filter((x) => !setA.has(x)).length}`);
    }
    totalSkipped += skipped;
    totalCandidates += candidateIds.size;
    totalScoredExactly += scoredExactly;
    console.log(
      `  "${query.slice(0, 40).padEnd(40)}" candidates ${String(candidateIds.size).padStart(6)}  skipped ${String(skipped).padStart(6)} (${((skipped / candidateIds.size) * 100).toFixed(1)}%)  identical=${same}`,
    );
  }

  console.log(`\nidentical top-${LIMIT}: ${identical}/${queries.length}`);
  console.log(`candidates ${totalCandidates}, skipped by bound ${totalSkipped} (${((totalSkipped / totalCandidates) * 100).toFixed(1)}%)`);
  console.log(`exact cosines computed ${totalScoredExactly} instead of ${totalCandidates} (${(totalCandidates / totalScoredExactly).toFixed(2)}x fewer)`);
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
