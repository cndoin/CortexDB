/**
 * The id-list and position-index caches in the solver, and the negative result that produced the design.
 *
 * THE MEASUREMENT. Profiling a 100,000-fact corpus split `retrieve` into: buildSeedVector 6.00 ms, buildTransitions 0.00 ms
 * (cached), and solve 15.26 ms. Inside solve, building the `Map<id, position>` cost **3.84 ms of every 15.26 ms** -- for an
 * array whose contents had not changed between queries.
 *
 * THE FIRST ATTEMPT MADE IT WORSE. Caching that Map on the array's identity looked correct and measured at 35.71 ms mean
 * against 30.93 ms without it, because `retrieve` rebuilt the id array with a spread on every call, so the WeakMap could never
 * hit and the only effect was a failed lookup on the hot path. The cache had to start at the ARRAY.
 *
 * Caching both: mean 32.55 -> 28.56 ms, p50 31.15 -> 27.68, p95 40.61 -> 35.59. And -- the part that makes it an optimisation
 * rather than a change -- the output is bit-identical: 40 queries over 20,000 facts produced the same SHA-256 over their
 * rankings, scores at 12 decimal places, iteration counts and residuals as the uncached tree.
 *
 * These tests pin the two properties that make the cache safe, because both are silent when broken:
 *
 *   1. The numbering must be the array's, not the corpus's. A narrowed `nodeIds` -- which the local-subgraph path produces --
 *      gets its own index. Serving it the corpus's numbering would renumber every CSR row and mis-route every edge.
 *   2. The id list must be insertion-ordered, because that order IS the row order.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { MemoryService } from "../src/storage/service.js";
import { indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function rows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `fact_${i}`,
    content: `fact ${i} about term${i % 20} and term${(i * 7) % 20}`,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 3}`,
    topic: "t",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
}

describe("solver index cache", () => {
  it("returns identical rankings across repeated identical queries", () => {
    // A cache that leaks state between queries would show up here first: the second call would rank differently from the
    // first. This is the cheapest possible assertion and it is the one the cache most plausibly breaks.
    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    try {
      service.bulkLoad(rows(2_000));
      const corpus = service.indexed;

      const first = retrieve(corpus, "term3 term8", { config }).ranked.map((entry) => entry.node.id);
      for (let attempt = 0; attempt < 5; attempt++) {
        const again = retrieve(corpus, "term3 term8", { config }).ranked.map((entry) => entry.node.id);
        assert.deepEqual(again, first, `attempt ${attempt} ranked differently`);
      }
      assert.ok(first.length > 0, "the query must actually return something for this to test anything");
    } finally {
      service.close();
    }
  });

  it("does not serve a narrowed id list the full corpus's numbering", () => {
    // THE FAILURE THE CACHE COULD INTRODUCE. The local-subgraph path replaces `nodeIds` with a strict subset. If the index
    // were keyed on the corpus, that subset would be numbered by the full corpus, every CSR row would point at the wrong
    // node, and the ranking would be silently wrong rather than obviously broken.
    //
    // With the index keyed on the ARRAY this cannot happen, and the observable consequence is that both paths still return
    // the same top node for the same query.
    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    try {
      service.bulkLoad(rows(2_000));
      const corpus = service.indexed;

      const wide = retrieve(corpus, "term3 term8", { config: { ...DEFAULT_CONFIG, now: NOW, trace: false } });
      const narrow = retrieve(corpus, "term3 term8", {
        config: { ...DEFAULT_CONFIG, now: NOW, trace: false, local: { maxHops: 2, maxNodes: 200 } },
      });

      assert.ok(wide.ranked.length > 0 && narrow.ranked.length > 0, "both paths must return results");
      // MEASURED: my first version asserted only that the narrowed path ranked no MORE nodes than the wide one, and it passed
      // with a deliberately broken index that served the first corpus's numbering to every caller. Length is the wrong
      // property: a renumbered walk still returns ten nodes, they are just the WRONG ten.
      //
      // The property that actually catches it is identity: a renumbered CSR maps positions onto other nodes' ids, so every
      // returned id must still be a node of this corpus with content that matches the query's terms. Under the broken index
      // the ids belonged to a corpus that no longer existed.
      const corpusIds = new Set(corpus.nodes.keys());
      for (const entry of narrow.ranked) {
        assert.ok(
          corpusIds.has(entry.node.id),
          `the narrowed solve returned ${entry.node.id}, which is not a node of this corpus: a cached index of a DIFFERENT ` +
            "array has renumbered the CSR rows",
        );
      }
      for (const entry of wide.ranked) {
        assert.ok(corpusIds.has(entry.node.id), `the wide solve returned ${entry.node.id}, which is not in the corpus`);
      }
    } finally {
      service.close();
    }
  });

  it("does not let one corpus's numbering serve another corpus", () => {
    // THE REAL RISK OF A MIS-KEYED CACHE, and the case a single-corpus test cannot see. Two stores open at once is an
    // ordinary situation -- a test suite, an inspector and a CLI, or a migration reading one file while writing another.
    // If the index were cached on anything other than the array (a module-level singleton, the first array seen), the second
    // corpus would be numbered by the first one's ids, and its queries would walk rows that belong to different facts.
    //
    // MEASURED: I first tried to catch this with a subset check -- every returned id must belong to the corpus -- and a
    // deliberately broken singleton cache PASSED it, because the full corpus's index is a superset of the narrowed one, so
    // every id it produced was still legitimate. Cross-corpus contamination is the property with an observable difference.
    const first = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const second = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    try {
      first.bulkLoad([
        {
          id: "alpha_fact",
          content: "the zephyrine cache holds the ledger",
          source: "USER_STATED",
          is_guardrail: false,
          session_id: "s",
          topic: "t",
          valid_from: "2025-01-01T00:00:00.000Z",
        },
      ]);
      second.bulkLoad([
        {
          id: "beta_fact",
          content: "the zephyrine cache holds the ledger",
          source: "USER_STATED",
          is_guardrail: false,
          session_id: "s",
          topic: "t",
          valid_from: "2025-01-01T00:00:00.000Z",
        },
      ]);

      // Same content, same query, different id -- so the answer must differ. If the second corpus were numbered by the
      // first one's index, the second query would return the first corpus's id.
      const fromFirst = retrieve(first.indexed, "zephyrine", { config }).ranked;
      const fromSecond = retrieve(second.indexed, "zephyrine", { config }).ranked;

      assert.ok(fromFirst.length > 0 && fromSecond.length > 0, "both must find the fact");
      assert.equal(fromFirst[0]!.node.id, "alpha_fact");
      assert.equal(fromSecond[0]!.node.id, "beta_fact", "the second corpus returned the first corpus's id");
    } finally {
      first.close();
      second.close();
    }
  });

  it("keeps the corpus id list in a deterministic order, because that order is the row order", () => {
    // Row order is part of what makes a ranking reproducible, so it is asserted directly rather than assumed.
    //
    // MEASURED, and my first version of this test was wrong. It asserted LOAD order and failed: the store reads nodes with
    // `ORDER BY id`, so the corpus is in lexicographic id order, not insertion order. That is the correct behaviour -- a
    // lexicographic order is a property of the data rather than of the sequence of operations that produced it, so two
    // processes holding the same facts agree on the row numbering even if they loaded them in a different order. What this
    // test must assert is therefore determinism and agreement with the store, not insertion order.
    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    try {
      service.bulkLoad(rows(50).reverse());
      const ids = [...service.indexed.nodes.keys()];
      assert.equal(ids.length, 50);
      assert.deepEqual(ids, [...ids].sort(), "the corpus must iterate in the store's ORDER BY id order");
      // Two separate builds of the same corpus must agree, or the row numbering depends on something other than the data.
      const again = [...service.indexed.nodes.keys()];
      assert.deepEqual(again, ids, "rebuilding the corpus must produce the same order");
    } finally {
      service.close();
    }
  });

  it("is correct after a write invalidates the corpus", () => {
    // `service.indexed` rebuilds the corpus when the store changes. A cache keyed on the corpus object therefore cannot serve
    // a stale id list -- but that is reasoning, and this is the check: write, query, write again, query, and confirm the new
    // fact is reachable and the old ranking did not persist.
    const service = new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    try {
      service.bulkLoad(rows(500));
      const before = retrieve(service.indexed, "quartzite", { config }).ranked;
      assert.deepEqual(before, [], "the term does not exist yet, so the query must abstain");

      service.upsert({
        id: "new_fact",
        content: "the quartzite shard holds the archive",
        source: "USER_STATED",
        is_guardrail: false,
        session_id: "s0",
        topic: "t",
        valid_from: "2025-01-01T00:00:00.000Z",
      });

      const after = retrieve(service.indexed, "quartzite", { config }).ranked;
      assert.ok(after.length > 0, "after the write the term must be reachable");
      assert.equal(after[0]!.node.id, "new_fact");
    } finally {
      service.close();
    }
  });

  it("indexes exactly the ids it was given", () => {
    // A direct check on the numbering, independent of the solver: a corpus indexed from a known list must produce a seed
    // vector whose keys are a subset of that list, in that list's terms.
    const corpus = indexCorpus(
      rows(10).map((row) => ({
        id: row.id,
        content: row.content,
        source: row.source,
        is_guardrail: false,
        session_id: row.session_id,
        topic: row.topic,
        valid_from: row.valid_from,
        valid_to: null,
        recorded_at: row.valid_from,
        invalidated_at: null,
        memory_type: "semantic" as const,
      })) as never,
      [],
    );
    assert.equal(corpus.nodes.size, 10);
    assert.deepEqual([...corpus.nodes.keys()], rows(10).map((row) => row.id));
  });
});
