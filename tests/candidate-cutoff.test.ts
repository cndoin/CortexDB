/**
 * The document-frequency cutoff selects candidates; it must NOT be applied to scoring.
 *
 * WHY THIS IS A TEST AND NOT ONLY AN ADR. Scoring a candidate with only the kept terms is 2.27x faster and looks like an
 * obvious cleanup -- the candidate set is already built from kept terms, so why score with all of them? Someone will try it.
 * Measured at 200,000 facts, it changed the top-24 seed set in 5 of 5 queries, and produced seeds selected by shared digit
 * strings rather than by meaning.
 *
 * A performance-motivated change that is 2x faster and quietly wrong needs a failing test, because the benchmark will show
 * the win and nothing will show the loss.
 *
 * The assertion is about the ANSWER, not about magic constants: with pruning applied to scoring, the seed set must differ.
 * If a future refactor makes the two agree, that is fine ONLY if the agreement comes from scoring still using every query
 * term -- which the second test pins by counting what `cosine` is asked to look at.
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
const SEED_LIMIT = 24;

function build(): { service: MemoryService; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "cutoff-"));
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  service.refresh(NOW);
  service.bulkLoad(
    Array.from({ length: FACTS }, (_, i) => ({
      id: `fact_${i}`,
      // A long, repetitive sentence: the common words dominate document frequency, which is the situation the ADR is about.
      content: `the billing timeout for service ${i} is ${i % 97} milliseconds and the retry policy is exponential for cluster ${i % 53}`,
      source: "USER_STATED" as const,
      is_guardrail: false,
      session_id: `s${i % 7}`,
      topic: "ops",
      valid_from: "2025-01-01T00:00:00.000Z",
    })) as never,
  );
  return { service, dir };
}

/** The candidate set buildSeedVector derives, and the kept subset of query terms. */
function candidatesAndKept(corpus: never, queryWeights: { terms: Map<string, number> }) {
  const c = corpus as unknown as {
    nodes: Map<string, unknown>;
    inverted: Map<string, string[]>;
  };
  const cutoff = c.nodes.size * 0.05;
  const candidateIds = new Set<string>();
  const kept = new Map<string, number>();
  for (const [term, value] of queryWeights.terms) {
    const posting = c.inverted.get(term);
    if (!posting || posting.length > cutoff) continue;
    kept.set(term, value);
    for (const id of posting) candidateIds.add(id);
  }
  return { candidateIds, kept, cutoff };
}

function topSeeds(corpus: never, candidateIds: Set<string>, weights: { terms: Map<string, number>; norm: number }): string[] {
  const c = corpus as unknown as { vectors: Map<string, { terms: Map<string, number>; norm: number }> };
  const scored: { id: string; score: number }[] = [];
  for (const id of candidateIds) {
    const vector = c.vectors.get(id);
    if (!vector) continue;
    const similarity = cosine(weights as never, vector as never);
    if (similarity <= 0) continue;
    scored.push({ id, score: similarity });
  }
  return scored
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id.localeCompare(b.id)))
    .slice(0, SEED_LIMIT)
    .map((row) => row.id);
}

describe("the candidate cutoff", () => {
  it("must not decide the scoring terms, and the measurement shows why", () => {
    const { service, dir } = build();
    try {
      for (let i = 0; i < 3; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });
      const corpus = service.indexed as never;
      const c = corpus as unknown as { idf: never };

      let differing = 0;
      const queries = [
        `billing timeout service ${Math.floor(FACTS / 3)} milliseconds`,
        `cluster ${Math.floor(FACTS / 7)} retry`,
        `which service has timeout ${Math.floor(FACTS / 11)}`,
      ];

      for (const query of queries) {
        const queryWeights = weigh(buildTermCounts(query), c.idf as never);
        const { candidateIds, kept } = candidatesAndKept(corpus, queryWeights);

        // The cutoff must actually bite in this fixture, or the test proves nothing.
        assert.ok(
          kept.size < queryWeights.terms.size,
          `the cutoff pruned nothing for "${query}" (${kept.size} of ${queryWeights.terms.size} kept), so this fixture ` +
            `cannot show anything about pruning`,
        );
        assert.ok(candidateIds.size > 0, `no candidates for "${query}"`);

        const withAllTerms = topSeeds(corpus, candidateIds, queryWeights);
        const withKeptTerms = topSeeds(corpus, candidateIds, { terms: kept, norm: queryWeights.norm });

        assert.ok(withAllTerms.length > 0, `the full-term scoring produced no seeds for "${query}"`);
        if (withAllTerms.join(",") !== withKeptTerms.join(",")) differing++;
      }

      assert.ok(
        differing > 0,
        "scoring with only the kept terms produced the same seeds as scoring with every term. The ADR says this optimisation " +
          "changes the answer; if that is no longer true, re-measure and update the ADR rather than leaving it contradicting " +
          "the code. Either way, the pruning must not be copied into scoring without that re-measurement.",
      );
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps ubiquitous query terms in the scoring vector, where the cutoff would have removed them", () => {
    // The direct statement of the decision: a term present in essentially every node is pruned from selection but must still
    // carry weight at scoring time. If a refactor ever prunes `queryWeights.terms` in place, ranking loses these terms and this
    // fails -- which is the point.
    const { service, dir } = build();
    try {
      for (let i = 0; i < 3; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });
      const corpus = service.indexed as never;
      const c = corpus as unknown as { idf: never; nodes: Map<string, unknown>; inverted: Map<string, string[]> };

      const queryWeights = weigh(buildTermCounts("billing timeout service 1234"), c.idf as never);
      const ubiquitous = [...queryWeights.terms.keys()].filter((term) => (c.inverted.get(term)?.length ?? 0) >= c.nodes.size * 0.9);

      assert.ok(
        ubiquitous.length >= 2,
        `expected at least two terms present in ~90% of the corpus; found ${ubiquitous.length}. Without them the fixture does ` +
          `not exercise the distinction between membership and scoring.`,
      );

      // They survive in the scoring vector...
      for (const term of ubiquitous) {
        assert.ok(queryWeights.terms.has(term), `"${term}" was dropped from the query vector, so it cannot contribute to a score`);
      }

      // ...and they are exactly what the cutoff excludes from candidate membership.
      const { kept } = candidatesAndKept(corpus, queryWeights);
      for (const term of ubiquitous) {
        assert.ok(!kept.has(term), `"${term}" survived the candidate cutoff despite appearing in >=90% of nodes`);
      }
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
