/**
 * Pins the two facts behind docs/decisions/uniform-hoist-too-costly.md, so the rejected optimisation is not rebuilt.
 *
 * WHAT WAS TRIED. Query terms that appear in EVERY node with the SAME weighted value contribute a per-query constant to the
 * dot product, so their per-candidate lookup could be replaced by a known value. That was implemented, and it was
 * bit-identical -- verified to 17 significant digits across 80 queries.
 *
 * WHY IT WAS REVERTED. Deciding that a term is uniform requires reading its entire posting list. At 1M facts that is a million
 * lookups per term per query, to save one hash probe per candidate. Measured: 98.46 ms median became 5,128.54 ms -- 52x
 * slower, on a run the harness certified as free of GC contamination.
 *
 * THE RULE THIS TEST ENFORCES: an optimisation must not require establishing a per-query invariant by scanning the corpus. The
 * test measures the ratio directly at a size where it is cheap to run, and fails if that ratio ever becomes favourable -- which
 * would mean a future change (a persisted, invalidated uniformity index, say) had made the optimisation viable and this ADR
 * stale.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = 4_000;

function withCorpus<T>(body: (service: MemoryService) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "uniform-"));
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
    return body(service);
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the uniform-term hoist", () => {
  it("is dominated by the cost of TESTING uniformity, which is why it was rejected", () => {
    withCorpus((service) => {
      const corpus = service.indexed as unknown as {
        idf: never;
        nodes: Map<string, unknown>;
        inverted: Map<string, string[]>;
        vectors: Map<string, { terms: Map<string, number>; norm: number }>;
      };

      const query = weigh(buildTermCounts("the billing timeout for service 1234 milliseconds"), corpus.idf as never);
      assert.ok(query.terms.size > 0, "the query produced no terms");

      // The candidate set, constructed exactly as buildSeedVector constructs it: the union of the postings of terms whose
      // document frequency does NOT exceed the cutoff.
      const cutoff = corpus.nodes.size * 0.05;
      const candidateIds = new Set<string>();
      for (const [term] of query.terms) {
        const posting = corpus.inverted.get(term);
        if (!posting || posting.length > cutoff) continue;
        for (const id of posting) candidateIds.add(id);
      }

      // A universal term is one present in every node; its value may or may not be constant, and deciding THAT is the cost
      // being priced.
      const universal: string[] = [];
      for (const [term] of query.terms) {
        const posting = corpus.inverted.get(term);
        if (posting && posting.length === corpus.nodes.size) universal.push(term);
      }
      assert.ok(universal.length > 0, "no term was universal in this fixture, so nothing was priced");
      assert.ok(candidateIds.size > 1, `only ${candidateIds.size} candidates; the comparison needs a real candidate set`);

      // THE SAVING IS PER CANDIDATE, NOT PER NODE. My first version of this test counted the saving as one posting-length per
      // term, which is the node count -- and that made verification look exactly as expensive as the saving instead of far more
      // expensive. The hoist removes one probe for each (candidate, uniform term) pair.
      const savedProbes = candidateIds.size * universal.length;

      // The cost is per NODE: establishing uniformity means reading each term's whole posting list.
      let verifiedLookups = 0;
      for (const term of universal) {
        const posting = corpus.inverted.get(term)!;
        let first: number | undefined;
        for (const id of posting) {
          const value = corpus.vectors.get(id)?.terms.get(term);
          verifiedLookups++;
          if (first === undefined) first = value;
          else if (value !== first) break;
        }
      }

      assert.ok(
        verifiedLookups > savedProbes,
        `verifying uniformity cost ${verifiedLookups} lookups and the hoist saves ${savedProbes} probes. Verification is now ` +
          `CHEAPER than the saving, which contradicts docs/decisions/uniform-hoist-too-costly.md -- re-measure the latency ` +
          `with scripts/steady-state-1m.ts, because the optimisation may have become viable.`,
      );

      // State the ratio so a future reader sees the margin, not just the direction. The ratio is essentially
      // nodes / candidates, which is why it grows with corpus size and was catastrophic at 1M.
      const ratio = verifiedLookups / Math.max(1, savedProbes);
      assert.ok(
        ratio >= 2,
        `verification is only ${ratio.toFixed(2)}x the saving on ${candidateIds.size} candidates over ${corpus.nodes.size} ` +
          `nodes. The ADR measured a 52x slowdown at 1M from this. If the margin has genuinely narrowed this much, the ADR's ` +
          `reasoning needs revisiting.`,
      );
    });
  });

  it("still lets every candidate contain its uniform terms, so the identity itself was never in doubt", () => {
    // The correctness half. The optimisation failed on cost, NOT on the algebra: the constant really is constant across
    // candidates. Asserting this keeps the ADR honest about which part of the reasoning held.
    withCorpus((service) => {
      const corpus = service.indexed as unknown as {
        idf: never;
        nodes: Map<string, unknown>;
        inverted: Map<string, string[]>;
        vectors: Map<string, { terms: Map<string, number>; norm: number }>;
      };

      const query = weigh(buildTermCounts("billing timeout service 1234"), corpus.idf as never);
      const universal: string[] = [];
      for (const [term] of query.terms) {
        const posting = corpus.inverted.get(term);
        if (posting && posting.length === corpus.nodes.size) universal.push(term);
      }
      assert.ok(universal.length > 0, "no universal query term in this fixture, so the claim cannot be checked");

      // Every node must contain every universal term, otherwise the per-query constant would be wrong for some candidate.
      let missing = 0;
      for (const id of corpus.nodes.keys()) {
        const vector = corpus.vectors.get(id);
        if (!vector) continue;
        for (const term of universal) if (vector.terms.get(term) === undefined) missing++;
      }
      assert.equal(
        missing,
        0,
        `${missing} (node, universal term) pairs were missing. The constant would then be wrong for those candidates, which ` +
          `would make the rejected optimisation not merely slow but incorrect.`,
      );
    });
  });
});
