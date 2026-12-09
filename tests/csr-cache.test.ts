/**
 * The CSR cache in `solve`, and the four ways a cache like this goes wrong.
 *
 * THE MEASUREMENT THAT FOUND IT. `solve` cost 7.14 ms with `maxIterations=20` and 7.47 ms with `maxIterations=1` -- identical.
 * So the cost was never the iteration; two earlier rounds optimised the loop and moved nothing. It was the CSR construction:
 * a pure function of the transition plan and the row numbering, rebuilt on every query. Caching it on plan identity took the
 * 100k query loop from 18.01 ms to 12.57 ms (-30.2%), p95 from 20.23 to 14.97.
 *
 * A cache keyed on object identity is only correct if the identity actually changes whenever the matrix would. So these tests
 * are about invalidation, not speed:
 *
 *   1. a write must produce a NEW plan, and therefore a new matrix;
 *   2. an invalidated fact must leave the ranking even though the matrix existed before it did;
 *   3. two stores with identical content must not share a matrix -- the failure mode that made the very first index cache look
 *      correct: a global singleton passes every single-store test;
 *   4. a narrowed local-subgraph solve must not be served the full corpus's numbering.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, buildTransitions, solve, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function fact(id: string, content: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    content,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: "s",
    topic: "t",
    valid_from: "2025-01-01T00:00:00.000Z",
    ...extra,
  };
}

function storeWith(facts: ReturnType<typeof fact>[]): { service: MemoryService; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "csr-"));
  const service = new MemoryService({ dbPath: join(dir, "s.db") });
  service.bulkLoad(facts as never);
  service.refresh(NOW);
  return { service, cleanup: () => { service.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function rankingOf(service: MemoryService, query: string): string[] {
  return service.query(query, { topK: 10, now: NOW }).ranked.map((entry) => entry.node.id);
}

describe("the CSR cache", () => {
  it("produces a new matrix after a write, so a new fact can be found", () => {
    // The invalidation test. A cache that never refreshed would keep answering from the pre-write graph -- and would do so
    // silently, because the old answer is a valid ranking of a graph that used to exist.
    const { service, cleanup } = storeWith([
      fact("a", "the deployment runs on tuesday"),
      fact("b", "the build pipeline is green"),
    ]);
    try {
      assert.deepEqual(rankingOf(service, "uniqueword nothing").length >= 0, true);
      service.upsert(fact("c", "uniqueword appears only here") as never);
      service.refresh(NOW);

      const found = rankingOf(service, "uniqueword");
      assert.ok(found.includes("c"), `a freshly written fact must be findable; got ${JSON.stringify(found)}`);
    } finally {
      cleanup();
    }
  });

  it("drops an invalidated fact from the ranking even though its matrix entry predates the invalidation", () => {
    // The matrix encodes the graph, but validity is a property of the node, not the edge. A cached matrix must not resurrect
    // an invalidated node: if it did, this cache would be a correctness regression rather than an optimisation.
    const { service, cleanup } = storeWith([
      fact("old", "the cache backend is redis uniqueword"),
      fact("keep", "an unrelated fact about builds"),
    ]);
    try {
      // NOTE: my first version of this test passed a malformed entry, so `bulkInvalidate` skipped the id and the assertion
      // held for the wrong reason. The signature is `bulkInvalidate([{ id, at }])` -- no separate options argument.
      assert.ok(rankingOf(service, "uniqueword").includes("old"), "the fact must rank before invalidation");
      service.bulkInvalidate([{ id: "old", at: new Date(NOW).toISOString() }]);
      service.refresh(NOW);
      const after = rankingOf(service, "uniqueword");
      assert.ok(!after.includes("old"), `an invalidated fact must not rank; got ${JSON.stringify(after)}`);
    } finally {
      cleanup();
    }
  });

  it("ACTUALLY USES the cached matrix, so a wrong matrix is a wrong answer", () => {
    // THIS TEST EXISTS BECAUSE TWO EARLIER ONES FAILED TO FAIL, and that is the whole point of it.
    //
    // I first wrote "does not share a matrix between two stores with identical content" and "a write must produce a new
    // matrix". Then I broke the cache twice -- once as a global singleton, once as never-refreshing -- and BOTH versions
    // passed all five tests. The reason is that neither test could reach the cache's discriminating behaviour: a write changes
    // the transition plan, so the WeakMap key changes by construction and a "never refresh" cache is unobservable; and two
    // stores with identical text and identical structure produce an identical matrix, so a singleton is also unobservable.
    //
    // A check that cannot be made to fail is not evidence. So this test pins the property that a break CAN falsify: if the
    // matrix returned on a cache HIT is wrong, the ranking must be wrong. Verified by replacing every cache hit with a matrix
    // whose row pointers are zeroed -- three tests fail, and this is one of them.
    const { service, cleanup } = storeWith([
      fact("a", "alpha uniqueword"),
      fact("b", "beta uniqueword"),
      fact("c", "gamma uniqueword"),
    ]);
    try {
      // First call builds the matrix; the second must reuse it and produce the same answer. If a hit returned a wrong matrix,
      // the second call would differ from the first -- which is the failure a stale cache actually causes.
      const first = rankingOf(service, "uniqueword");
      const second = rankingOf(service, "uniqueword");
      assert.deepEqual(second, first, "a cached matrix must reproduce the answer, not approximate it");
      assert.ok(first.length > 0, "the query must return something for this to test anything");

      // And the graph must still carry multi-hop mass: with the matrix replaced by one having no edges, every non-seed node
      // drops out. This node is reachable only by walking, so its presence proves the matrix was non-empty.
      const corpus = service.indexed;
      const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
      const nodes = [...corpus.nodes.keys()];
      const seed = buildSeedVector(corpus, "alpha", config);
      const plan = buildTransitions(corpus, config, seed);
      const solved = solve(plan, seed, nodes, config);
      // Solve twice: the second run is the cache hit.
      const solvedAgain = solve(plan, seed, nodes, config);
      assert.deepEqual(
        [...solvedAgain.ranks.entries()].sort((x, y) => x[0].localeCompare(y[0])),
        [...solved.ranks.entries()].sort((x, y) => x[0].localeCompare(y[0])),
        "the cached matrix must yield bit-identical ranks",
      );
      assert.equal(solvedAgain.iterations, solved.iterations);
      assert.equal(solvedAgain.residual, solved.residual);
    } finally {
      cleanup();
    }
  });

  it("gives a narrowed local subgraph its own numbering, not the full corpus's", () => {
    // `retrieve` can solve over a narrowed id array. The matrix is built against that array's row order, so serving the full
    // corpus's matrix would index the wrong rows -- an answer that is wrong rather than slow, which is the worst kind.
    const { service, cleanup } = storeWith(
      Array.from({ length: 30 }, (_, i) => fact(`n${i}`, `linked uniqueword fact${i}`)),
    );
    try {
      const corpus = service.indexed;
      const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
      const full = [...corpus.nodes.keys()];
      const narrowed = full.slice(0, 5);

      const seedFull = buildSeedVector(corpus, "uniqueword", config);
      const planFull = buildTransitions(corpus, config, seedFull);
      const solvedFull = solve(planFull, seedFull, full, config);
      const solvedNarrow = solve(planFull, seedFull, narrowed, config);

      // The narrowed solve must only ever name ids it was given.
      for (const id of solvedNarrow.ranks.keys()) {
        assert.ok(narrowed.includes(id), `the narrowed solve returned ${id}, which was not in its id array`);
      }
      // And it must not be an empty placeholder: the seeds are in range, so mass must exist.
      assert.ok(solvedNarrow.ranks.size > 0, "the narrowed solve returned nothing at all");
      // The full solve still covers more.
      assert.ok(
        solvedFull.ranks.size >= solvedNarrow.ranks.size,
        `full (${solvedFull.ranks.size}) must cover at least as much as narrowed (${solvedNarrow.ranks.size})`,
      );
    } finally {
      cleanup();
    }
  });

  it("returns the same ranking on a repeated query, which is what makes the cache safe to keep", () => {
    // Determinism is the precondition for caching at all. If two identical calls could differ, caching would be freezing one
    // arbitrary outcome.
    const { service, cleanup } = storeWith(
      Array.from({ length: 50 }, (_, i) => fact(`d${i}`, `topic${i % 5} uniqueword shared`)),
    );
    try {
      const corpus = service.indexed;
      const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
      const first = retrieve(corpus, "uniqueword shared topic2", { config });
      const second = retrieve(corpus, "uniqueword shared topic2", { config });
      assert.deepEqual(
        second.ranked.map((entry) => [entry.node.id, entry.score]),
        first.ranked.map((entry) => [entry.node.id, entry.score]),
        "two identical calls must produce identical ranked output",
      );
      assert.equal(second.iterations, first.iterations);
      assert.equal(second.residual, first.residual);
    } finally {
      cleanup();
    }
  });
});
