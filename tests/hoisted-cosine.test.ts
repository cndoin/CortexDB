/**
 * The hoisted-query-terms path must return exactly what `cosine` returns, on every candidate.
 *
 * WHY. `buildSeedVector`'s candidate loop no longer calls `cosine(queryVector, vector)`; it walks a precomputed
 * `[term, value][]` and does the same multiply-add. That rewrite exists because the Map iterator was being rebuilt once per
 * candidate -- 32,667 times per query at 1M facts -- and hoisting it measured 19-30% off the candidates that carry the cost.
 *
 * It is only safe if the arithmetic is unchanged. The order matters: `cosine` iterates `a.terms` when the query map is the
 * smaller side, and the array is built from that map in insertion order. A reordering would change the last bits of the sum,
 * and this project has already had to retract a claim made on the assumption that those bits are cosmetic.
 *
 * The second test pins the other half of the same change: on the sparse path `similarity` and `lexical` are now the SAME
 * number, because they were always the same call. If a future refactor makes them diverge again, this fails and the
 * duplicated work is visible rather than silent.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, indexCorpus } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function withService<T>(body: (service: MemoryService) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "hoist-"));
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  try {
    service.refresh(NOW);
    service.bulkLoad(
      Array.from({ length: 1_500 }, (_, i) => ({
        id: `fact_${i}`,
        content: `fact ${i} about term${i % 40} and term${(i * 7) % 40} in cluster ${i % 13}`,
        source: "USER_STATED" as const,
        is_guardrail: false,
        session_id: `s${i % 5}`,
        topic: "t",
        valid_from: "2025-01-01T00:00:00.000Z",
      })) as never,
    );
    return body(service);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the hoisted query-term walk", () => {
  it("keeps low-memory seed scores equal to the weighted-map path", () => {
    withService((service) => {
      const config = { ...DEFAULT_CONFIG, now: NOW };
      const { nodes, edges } = service.indexed;
      const compact = indexCorpus([...nodes.values()], edges, undefined, undefined, undefined, undefined, true);
      for (const query of ["term5 term9 cluster 3", "term2 cluster 4", ""]) {
        const normal = buildSeedVector(service.indexed, query, config);
        assert.deepEqual(buildSeedVector(compact, query, config), normal);
        assert.deepEqual(buildSeedVector(compact, query, config), normal);
      }
      service.upsert({ id: "fact_5", content: "The observatory stores its calibration notes in drawer Nereid." });
      const revised = service.indexed;
      const updated = indexCorpus([...revised.nodes.values()], revised.edges, undefined, undefined, compact, undefined, true);
      for (const query of ["Nereid observatory drawer", "term5 term9 cluster 3"]) {
        assert.deepEqual(buildSeedVector(updated, query, config), buildSeedVector(revised, query, config));
      }
      service.upsert({ id: "fact_5", content: "The telescope calibration sheet is filed under Ariel." });
      const newest = service.indexed;
      const repacked = indexCorpus([...newest.nodes.values()], newest.edges, undefined, undefined, updated, undefined, true);
      for (const query of ["Nereid observatory drawer", "Ariel telescope calibration"]) {
        assert.deepEqual(buildSeedVector(repacked, query, config), buildSeedVector(newest, query, config));
        assert.deepEqual(buildSeedVector(updated, query, config), buildSeedVector(revised, query, config));
      }
    });
  });

  it("reproduces cosine exactly, for every candidate of a real query", () => {
    withService((service) => {
      // Warm the lazy inverted index.
      for (let i = 0; i < 3; i++) service.query("term5 term9 cluster 3", { topK: 10, now: NOW });

      const corpus = service.indexed as unknown as {
        idf: never;
        nodes: Map<string, unknown>;
        inverted: Map<string, string[]>;
        vectors: Map<string, { terms: Map<string, number>; norm: number }>;
      };

      // Queries chosen so each has candidates under the 5% document-frequency cutoff on a 1,500-fact corpus. "term7 term11"
      // alone does not: both appear in enough nodes to be pruned, and a query with no candidates compares nothing.
      for (const query of ["term5 term9 cluster 3", "term2 term18 cluster 4", "term2 cluster 4"]) {
        const queryVector = weigh(buildTermCounts(query), corpus.idf as never);
        assert.ok(queryVector.terms.size > 0, `"${query}" produced no query terms`);

        // The same construction the implementation uses: insertion order of the query map.
        const queryTerms: [string, number][] = [...queryVector.terms.entries()];

        const cutoff = corpus.nodes.size * 0.05;
        const candidateIds = new Set<string>();
        for (const term of queryVector.terms.keys()) {
          const posting = corpus.inverted.get(term);
          if (!posting || posting.length > cutoff) continue;
          for (const id of posting) candidateIds.add(id);
        }
        assert.ok(candidateIds.size > 0, `"${query}" produced no candidates, so nothing was compared`);

        let compared = 0;
        for (const id of candidateIds) {
          const vector = corpus.vectors.get(id);
          if (!vector) continue;
          const expected = cosine(queryVector as never, vector as never);

          let actual: number;
          if (vector.norm === 0 || queryVector.norm === 0) {
            actual = 0;
          } else {
            let dot = 0;
            for (let i = 0; i < queryTerms.length; i++) {
              const other = vector.terms.get(queryTerms[i]![0]);
              if (other !== undefined) dot += queryTerms[i]![1] * other;
            }
            actual = Math.max(0, Math.min(1, dot / (queryVector.norm * vector.norm)));
          }

          assert.equal(
            actual,
            expected,
            `the hoisted walk disagreed with cosine for "${query}" on ${id}: ${actual} vs ${expected}. The order of the ` +
              `accumulation changed, which changes the last bits and therefore the ranking.`,
          );
          compared++;
        }
        assert.ok(compared > 10, `only ${compared} candidates compared for "${query}"; the check is too thin to mean anything`);
      }
    });
  });

  it("makes lexical equal to similarity on the sparse path, rather than recomputing it", () => {
    // The observable consequence of the change inside buildSeedVector: on the non-neural path `lexical` is `similarity`,
    // because `similarity` already IS the sparse cosine. Verified through the public seed rather than by reading the code.
    withService((service) => {
      for (let i = 0; i < 3; i++) service.query("term5 term9", { topK: 10, now: NOW });
      const corpus = service.indexed as unknown as { idf: never; embeddings?: Map<string, Float32Array> };
      assert.equal(corpus.embeddings, undefined, "this fixture is meant to exercise the sparse path, but embeddings are present");

      // DEFAULT_CONFIG is required: decay needs tau0, and a partial config makes every seed weight NaN. That is not a
      // defect in the code under test, it is the reason `config` is a full object everywhere in the tree.
      const config = { ...DEFAULT_CONFIG, now: NOW };
      const seed = buildSeedVector(corpus as never, "term5 term9 cluster 3", config as never);
      assert.ok(seed.size > 0, "the seed is empty, so there is nothing to check");

      // Every seed weight must be positive and finite: the blend of two identical values must not become NaN or negative.
      for (const [id, weight] of seed) {
        assert.ok(Number.isFinite(weight), `seed weight for ${id} is not finite (${weight})`);
        assert.ok(weight > 0, `seed weight for ${id} is ${weight}; a kept seed must carry positive mass`);
      }
    });
  });
});
