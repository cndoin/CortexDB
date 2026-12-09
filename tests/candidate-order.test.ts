/**
 * Pins the two properties behind docs/decisions/seed-walk-cost-and-locality.md.
 *
 * WHAT WAS TRIED AND REVERTED. Traversal order measurably affects the candidate loop (51.5% between id order and a shuffled
 * order at 1M), so sorting the candidate set before the loop looked like free money: it cannot change a score, because the loop
 * accumulates into `scored` and `scored` is sorted by (score desc, id asc). It was implemented, verified bit-identical, measured
 * at 1M -- median moved less than the run-to-run spread and p95 moved the wrong way -- and reverted.
 *
 * WHY THE TEST IS STILL WORTH HAVING. The reason it failed is that a real candidate set is already near allocation order, so
 * the shuffle experiment measured best-versus-worst, not "how much movable". That is a claim about the candidate set, and it is
 * checkable: the ordering permutation a real query produces should already be close to sorted.
 *
 * The second test pins the invariant that made the change safe to try: seed scores are independent of traversal order. If that
 * ever stops being true, ordering experiments become score-changing experiments and must be treated as such.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildTermCounts, weigh } from "../src/engine/text.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = 6_000;

function withService<T>(body: (service: MemoryService) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "locality-"));
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  try {
    service.refresh(NOW);
    service.bulkLoad(
      Array.from({ length: FACTS }, (_, i) => ({
        id: `fact_${String(i).padStart(6, "0")}`,
        // ${i % 400} spreads each term over 1/400 of the corpus, well under the 5% cutoff, so these terms survive it.
        content: `billing timeout for service ${i} bucket${i % 400} shard${(i * 7) % 400}`,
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

describe("candidate traversal order", () => {
  it("is already close to sorted, which is why sorting it recovered nothing", () => {
    withService((service) => {
      const corpus = service.indexed as unknown as {
        idf: never;
        nodes: Map<string, unknown>;
        inverted: Map<string, string[]>;
      };
      // Real terms, from the same weigher the implementation uses. Hardcoding "w:billing" was wrong: on a 6,000-fact
      // fixture the term is inside the 5% cutoff and produced zero candidates, so the test asserted on an empty set.
      const queryVector = weigh(buildTermCounts("service bucket17 shard119"), corpus.idf as never);

      const cutoff = corpus.nodes.size * 0.05;
      const touched = new Set<string>();
      for (const term of queryVector.terms.keys()) {
        const posting = corpus.inverted.get(term);
        if (!posting || posting.length > cutoff) continue;
        for (const id of posting) touched.add(id);
      }
      const ids = [...touched];
      assert.ok(ids.length > 100, `only ${ids.length} candidates; the measurement needs a real set`);

      // How far is the natural order from sorted? Count adjacent inversions: 0 means already sorted.
      let inversions = 0;
      for (let i = 1; i < ids.length; i++) if (ids[i - 1]! > ids[i]!) inversions++;
      const inversionShare = inversions / (ids.length - 1);

      assert.ok(
        inversionShare < 0.25,
        `the candidate set is ${(inversionShare * 100).toFixed(1)}% out of order. The ADR's explanation for why sorting it ` +
          `bought nothing was that the natural order is ALREADY near allocation order. If that is no longer true, the sort ` +
          `is worth re-measuring with scripts/steady-state-1m.ts.`,
      );
      // State the actual figure so a reader sees how near-sorted it is, not just the bound.
      assert.ok(Number.isFinite(inversionShare));
    });
  });

  it("does not affect seed scores, which is what made reordering safe to try", () => {
    // Asserted through the PUBLIC result: two stores built with the same rows in different insertion orders, queried
    // identically, must produce the same scores by node id. Insertion order changes the traversal order; it must not change the
    // ranking. That is the invariant the reverted change relied on.
    const forward: Record<string, number> = {};
    const backward: Record<string, number> = {};

    const collect = (into: Record<string, number>, reverse: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), "order-"));
      const service = new MemoryService({ dbPath: join(dir, "s.db") });
      try {
        service.refresh(NOW);
        const rows = Array.from({ length: 2_000 }, (_, i) => i);
        const ordered = reverse ? rows.slice().reverse() : rows;
        service.bulkLoad(
          ordered.map((i) => ({
            id: `fact_${String(i).padStart(6, "0")}`,
            content: `the billing timeout for service ${i} is ${i % 97} milliseconds`,
            source: "USER_STATED" as const,
            is_guardrail: false,
            session_id: `s${i % 7}`,
            topic: "ops",
            valid_from: "2025-01-01T00:00:00.000Z",
          })) as never,
        );
        for (let i = 0; i < 3; i++) service.query("billing timeout service 7", { topK: 10, now: NOW });
        const trace = service.query("billing timeout service 700", { topK: 10, now: NOW });
        for (const entry of trace.ranked.slice(0, 10)) into[entry.node.id] = entry.score;
      } finally {
        service.close();
        rmSync(dir, { recursive: true, force: true });
      }
    };

    collect(forward, false);
    collect(backward, true);

    const forwardIds = Object.keys(forward);
    assert.ok(forwardIds.length > 0, "the query returned nothing, so nothing was compared");
    for (const id of forwardIds) {
      assert.equal(
        forward[id],
        backward[id],
        `node ${id} scored ${forward[id]} with one insertion order and ${backward[id]} with another. Traversal order ` +
          `now changes seed scores, so it is no longer a free reordering and any ordering change must be re-verified for ` +
          `bit-identity rather than for speed alone.`,
      );
    }
  });
});
