/**
 * The Cauchy-Schwarz seed prefilter is unavailable on this corpus. This pins the measurement that says so.
 *
 * WHY. Two correct upper bounds were built (docs/decisions/no-cauchy-schwarz-prefilter.md) and both skipped zero candidates.
 * The reason is a measurable quantity, not an opinion: the bound floor is |q_P| / |q| -- the fraction of the query's norm
 * carried by terms the document-frequency cutoff discarded -- while a bound must fall below the 24th-best score to exclude
 * anything. If the floor exceeds that score, no member of the Cauchy-Schwarz family can prune, and a future attempt should not
 * spend a round rediscovering it.
 *
 * The test asserts the two facts that make the conclusion true:
 *   1. the floor is larger than the threshold it must undercut, so pruning is impossible here;
 *   2. a candidate's norm sits almost entirely in pruned terms (so the tighter residual bound collapses into the loose one).
 *
 * If a future change to the cutoff or to term weighting makes either false, this test fails and the ADR becomes stale -- which
 * is exactly when someone should re-measure and, possibly, revisit the decision.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = 4_000;

type Split = {
  queryLabel: string;
  floor: number;
  twentyFourth: number;
  meanResidualShare: number;
  keptCount: number;
  prunedCount: number;
};

function measure(): Split[] {
  const dir = mkdtempSync(join(tmpdir(), "feasible-"));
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
    for (let i = 0; i < 3; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });

    const corpus = service.indexed as unknown as {
      idf: never;
      nodes: Map<string, unknown>;
      inverted: Map<string, string[]>;
      vectors: Map<string, { terms: Map<string, number>; norm: number }>;
    };
    const cutoff = corpus.nodes.size * 0.05;

    const queries = [
      `the billing timeout for service ${Math.floor(FACTS / 3)}`,
      `billing timeout service ${Math.floor(FACTS / 5)} milliseconds`,
      `which service has timeout ${Math.floor(FACTS / 7)}`,
    ];

    return queries.map((label) => {
      const q = weigh(buildTermCounts(label), corpus.idf as never);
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
      assert.ok(candidateIds.size > 0, `no candidates for "${label}", so the measurement is empty`);

      const scores: number[] = [];
      let residualSum = 0;
      let residualCount = 0;
      for (const id of candidateIds) {
        const vector = corpus.vectors.get(id);
        if (!vector || vector.norm === 0) continue;
        const similarity = cosine(q as never, vector as never);
        if (similarity > 0) scores.push(similarity);
        let keptSquares = 0;
        for (const term of kept.keys()) {
          const other = vector.terms.get(term);
          if (other !== undefined) keptSquares += other * other;
        }
        const residual = Math.max(0, vector.norm * vector.norm - keptSquares);
        residualSum += Math.sqrt(residual) / vector.norm;
        residualCount++;
      }
      scores.sort((a, b) => b - a);
      assert.ok(scores.length >= 24, `only ${scores.length} scored candidates for "${label}"; need 24 to read a threshold`);

      return {
        queryLabel: label,
        floor: Math.sqrt(prunedSquares) / q.norm,
        twentyFourth: scores[23]!,
        meanResidualShare: residualSum / residualCount,
        keptCount: kept.size,
        prunedCount,
      };
    });
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the Cauchy-Schwarz seed prefilter", () => {
  it("cannot prune here, because the bound floor exceeds the score it must undercut", () => {
    for (const split of measure()) {
      assert.ok(split.prunedCount > 0, `nothing was pruned for "${split.queryLabel}", so there is no pruned-norm floor to measure`);
      assert.ok(
        split.floor > split.twentyFourth,
        `for "${split.queryLabel}" the floor is ${split.floor.toFixed(4)} and the 24th-best score is ` +
          `${split.twentyFourth.toFixed(4)}. The floor does NOT exceed the threshold, which contradicts ` +
          `docs/decisions/no-cauchy-schwarz-prefilter.md. Re-run scripts/bound-feasibility.ts: a prefilter may now be viable.`,
      );
    }
  });

  it("leaves almost no usable norm in the kept terms, which is why the tighter residual bound collapses", () => {
    // The tighter bound is (dot_K + |q_P| * sqrt(|v|^2 - |v_K|^2)) / (|q||v|). It only helps if sqrt(|v|^2 - |v_K|^2) is much
    // smaller than |v| -- that is, if a candidate's kept-term mass is most of its norm. Measured, it is not: the share is ~1.
    // Asserting it keeps the ADR honest about WHY bound 2 failed rather than only that it did.
    for (const split of measure()) {
      assert.ok(
        split.meanResidualShare > 0.9,
        `for "${split.queryLabel}" the mean residual share is ${split.meanResidualShare.toFixed(3)}, not > 0.9. If kept terms ` +
          `now carry most of a candidate's norm, the tighter bound in the ADR would no longer collapse and should be re-measured.`,
      );
    }
  });
});
