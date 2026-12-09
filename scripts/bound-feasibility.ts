/**
 * Is ANY Cauchy-Schwarz prefilter possible here? Measure the quantity that decides it.
 *
 * Both earlier bounds were CORRECT and skipped nothing. The reason is structural, not an implementation detail: the bound is
 *
 *   sim <= dot_K / (|q||v|) + |q_P| / |q|
 *
 * and `|q_P| / |q|` is a constant for the whole query. If that constant is close to 1, every bound is close to 1, nothing can
 * be excluded, and no amount of tightening the dot_K term helps.
 *
 * So measure:
 *   - |q_P| / |q|            the floor every bound is stuck above
 *   - the true score spread  how far the best candidate is from the 24th
 *   - how much of a candidate's norm sits in pruned terms, which sets how loose the residual term is
 *
 * If |q_P|/|q| exceeds the 24th-best score, the bound CANNOT prune, and the honest conclusion is that this family of
 * prefilters is unavailable for this corpus and query shape. That is worth stating plainly rather than shipping a bound that
 * looks clever and saves nothing.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = Number(process.argv[2] ?? 200_000);

const dir = mkdtempSync(join(tmpdir(), `feasible-${FACTS}-`));
const service = new MemoryService({ dbPath: join(dir, "s.db") });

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

  console.log(`\n${"query".padEnd(34)} ${"|q_P|/|q|".padStart(10)} ${"kept".padStart(5)} ${"pruned".padStart(7)} ${"best".padStart(7)} ${"24th".padStart(7)} ${"viable".padStart(7)}`);

  let viable = 0;
  for (const query of queries) {
    const q = weigh(buildTermCounts(query), corpus.idf);
    const kept = new Map<string, number>();
    let prunedSquares = 0;
    let prunedCount = 0;
    const candidateIds = new Set<string>();
    for (const [term, value] of q.terms) {
      const posting = corpus.inverted.get(term);
      if (!posting || posting.length > cutoff) {
        prunedSquares += value * value;
        prunedCount++;
        continue;
      }
      kept.set(term, value);
      for (const id of posting) candidateIds.add(id);
    }
    const qNorm = q.norm;
    const penalty = qNorm === 0 ? 1 : Math.sqrt(prunedSquares) / qNorm;

    const scores: number[] = [];
    let residualShare = 0;
    let residualCount = 0;
    for (const id of candidateIds) {
      const vector = corpus.vectors.get(id);
      if (!vector || vector.norm === 0) continue;
      const similarity = cosine(q, vector);
      if (similarity > 0) scores.push(similarity);
      let keptSquares = 0;
      for (const term of kept.keys()) {
        const other = vector.terms.get(term);
        if (other !== undefined) keptSquares += other * other;
      }
      const residual = Math.max(0, vector.norm * vector.norm - keptSquares);
      residualShare += Math.sqrt(residual) / vector.norm;
      residualCount++;
    }
    scores.sort((a, b) => b - a);
    const best = scores[0] ?? 0;
    const twentyFourth = scores[23] ?? 0;
    const canPrune = penalty < twentyFourth;
    if (canPrune) viable++;
    console.log(
      `  ${query.slice(0, 32).padEnd(32)} ${penalty.toFixed(4).padStart(10)} ${String(kept.size).padStart(5)} ${String(prunedCount).padStart(7)} ${best.toFixed(4).padStart(7)} ${twentyFourth.toFixed(4).padStart(7)} ${String(canPrune).padStart(7)}`,
    );
    console.log(
      `  ${"".padEnd(32)} mean residual share |v_P|/|v| = ${(residualShare / residualCount).toFixed(3)} over ${residualCount} candidates`,
    );
  }

  console.log(`\nqueries where any Cauchy-Schwarz bound could prune: ${viable}/${queries.length}`);
  console.log(
    viable === 0
      ? "the pruned terms carry too much query norm: the bound floor sits above the 24th-best score, so this family is unusable here"
      : "some queries are viable; a per-query decision could use the bound where it works and skip it otherwise",
  );
} finally {
  service.close();
  rmSync(dir, { recursive: true, force: true });
}
