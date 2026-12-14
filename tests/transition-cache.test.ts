/**
 * Transition-plan caching (module 17).
 *
 * A CACHE THAT RETURNS A STALE PLAN IS A RANKING BUG, and it is the kind that hides: the
 * numbers look plausible, the tests for the solver all pass, and the only symptom is that two
 * different queries sometimes return the same ranking. So the tests here are about the CACHE
 * KEY, not about speed:
 *
 *   - a query-independent plan is reused rather than rebuilt
 *   - a relevance-enabled config BYPASSES the cache, because that factor makes the plan
 *     query-specific and a cached one would answer the previous question
 *   - a temporal config keys on the instant, because the filter drops different edges at
 *     different times
 *   - a mutated corpus does not see the old plan
 *
 * The speed measurement lives in `scripts/profile-scale.ts`, not here: a timing assertion in a
 * test suite is either so loose it proves nothing or so tight it fails on a loaded CI runner.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildTransitions, indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_WEIGHTS } from "../src/engine/weights.js";
import { makeNode } from "../src/engine/node.js";
import { DEFAULT_CONFIG, type MemoryEdge } from "../src/engine/types.js";

/** The test-file convention: an edge is a plain row, and `id` is irrelevant to the transition build. */
function makeEdge(edge: Omit<MemoryEdge, "id" | "coactivation_count"> & { coactivation_count?: number }): MemoryEdge {
  return { id: 0, coactivation_count: 0, ...edge };
}

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

/** A small corpus with a branch, so a plan is non-trivial and a wrong one is visible. */
function corpus() {
  const nodes = [
    makeNode({ id: "a", content: "the billing timeout is ninety seconds", topic: "billing", alpha: 1 }),
    makeNode({ id: "b", content: "the ledger service runs three replicas", topic: "ledger", alpha: 0.8 }),
    makeNode({ id: "c", content: "the cache is invalidated on write", topic: "cache", alpha: 0.6 }),
    makeNode({ id: "d", content: "the queue depth peaked at ten thousand", topic: "queue", alpha: 0.4 }),
  ];
  const edges = [
    makeEdge({ from_id: "a", to_id: "b", kind: "CAUSED_BY", weight: 1 }),
    makeEdge({ from_id: "a", to_id: "c", kind: "CONSTRAINED_BY", weight: 1 }),
    makeEdge({ from_id: "b", to_id: "d", kind: "SUPPORTS", weight: 1 }),
  ];
  return indexCorpus(nodes, edges);
}

describe("the plan is reused when it cannot depend on the query", () => {
  it("returns the identical object for the same corpus and the same default config", () => {
    const indexed = corpus();
    const first = buildTransitions(indexed, { ...DEFAULT_CONFIG, now: NOW });
    const second = buildTransitions(indexed, { ...DEFAULT_CONFIG, now: NOW });
    assert.equal(second, first, "the second call should have returned the cached plan");
  });

  it("builds a fresh plan for a different corpus", () => {
    // The cache is a WeakMap on the corpus, so a new index cannot see the old plan. Asserted because a
    // module-level cache keyed on nothing would be the obvious mistake.
    const left = corpus();
    const right = corpus();
    const a = buildTransitions(left, { ...DEFAULT_CONFIG, now: NOW });
    const b = buildTransitions(right, { ...DEFAULT_CONFIG, now: NOW });
    assert.notEqual(a, b);
  });

  it("produces the same ranking on a second query as on the first", () => {
    // The end-to-end check that matters: a reused plan must not change an answer.
    const indexed = corpus();
    const first = retrieve(indexed, "billing timeout", { config: { ...DEFAULT_CONFIG, now: NOW } });
    const second = retrieve(indexed, "billing timeout", { config: { ...DEFAULT_CONFIG, now: NOW } });
    assert.deepEqual(
      second.ranked.map((entry) => entry.node.id),
      first.ranked.map((entry) => entry.node.id),
    );
  });
});

describe("the plan is NOT reused when it depends on the query", () => {
  it("bypasses the cache when the relevance factor is on", () => {
    // THE BUG THIS PREVENTS. With relevance enabled, the factor multiplies by the seed mass of the edge's
    // endpoints, so the plan genuinely differs per query. A cached plan would make the second query return the
    // FIRST query's ranking -- plausible numbers, wrong answer, and invisible without this test.
    const indexed = corpus();
    const relevanceConfig = {
      ...DEFAULT_CONFIG,
      now: NOW,
      weights: { ...DEFAULT_WEIGHTS, relevance: true },
    };

    // Seeds must be EDGE ENDPOINTS for the factor to see them: `relevanceFactor` reads the mass of the edge's
    // two ends, so mass on a node with no edges changes nothing. The first version of this test seeded "a" and
    // "d", where "d" has no outgoing edge, and the plans were legitimately identical -- the test was wrong, not
    // the cache.
    const first = buildTransitions(indexed, relevanceConfig, new Map([["a", 1]]));
    const second = buildTransitions(indexed, relevanceConfig, new Map([["b", 1]]));

    assert.notEqual(second, first, "a relevance-enabled plan must not be cached");

    // And the difference must be visible in the transitions, not merely in object identity.
    const firstRow = JSON.stringify([...first.transitions.entries()]);
    const secondRow = JSON.stringify([...second.transitions.entries()]);
    assert.notEqual(secondRow, firstRow, "different seed mass must produce a different plan");
  });

  it("keys the temporal plan on the instant", () => {
    // A temporal filter drops edges whose target is not true at `config.now`, so two instants can produce
    // different plans. If the key omitted the instant, the second query would silently reuse the first.
    const nodes = [
      makeNode({
        id: "old",
        content: "the region was Tokyo",
        valid_from: "2025-01-01T00:00:00.000Z",
        valid_to: "2025-06-01T00:00:00.000Z",
      }),
      makeNode({
        id: "new",
        content: "the region is Osaka",
        valid_from: "2025-06-01T00:00:00.000Z",
      }),
      makeNode({ id: "root", content: "the deployment ran in one region" }),
    ];
    const edges = [
      makeEdge({ from_id: "root", to_id: "old", kind: "SUPPORTS", weight: 1 }),
      makeEdge({ from_id: "root", to_id: "new", kind: "SUPPORTS", weight: 1 }),
    ];
    const indexed = indexCorpus(nodes, edges);

    const config = {
      ...DEFAULT_CONFIG,
      weights: { ...DEFAULT_WEIGHTS, temporal: true },
    };

    const before = buildTransitions(indexed, { ...config, now: Date.parse("2025-03-01T00:00:00.000Z") });
    const after = buildTransitions(indexed, { ...config, now: Date.parse("2025-09-01T00:00:00.000Z") });

    assert.notEqual(after, before, "a temporal plan must be keyed on the instant");

    // The earlier instant should keep the old region's edge and drop the new one; the later reverses it.
    const beforeRow = before.transitions.get("root") ?? [];
    const afterRow = after.transitions.get("root") ?? [];
    assert.ok(beforeRow.length > 0 && afterRow.length > 0);
    assert.notDeepEqual(
      beforeRow.map(([id]) => id),
      afterRow.map(([id]) => id),
      "the temporal filter must actually change which edges survive",
    );
  });
});

describe("the cache cannot outlive its corpus", () => {
  it("does not serve a plan after the index is rebuilt", () => {
    // The service rebuilds `indexed` on a data_version change, which produces a NEW corpus object, so the
    // WeakMap entry is unreachable. This asserts the mechanism rather than assuming it.
    const first = corpus();
    const planA = buildTransitions(first, { ...DEFAULT_CONFIG, now: NOW });

    const rebuilt = corpus();
    const planB = buildTransitions(rebuilt, { ...DEFAULT_CONFIG, now: NOW });

    assert.notEqual(planA, planB);
    assert.notEqual(planA.transitions, planB.transitions);
  });

  it("does not leak a plan across two services sharing a process", () => {
    // A module-level WeakMap is shared by every MemoryService in the process. Two services with different data
    // must not see each other's plans.
    const left = corpus();
    const right = indexCorpus(
      [makeNode({ id: "x", content: "an unrelated fact" })],
      [],
    );
    const leftPlan = buildTransitions(left, { ...DEFAULT_CONFIG, now: NOW });
    const rightPlan = buildTransitions(right, { ...DEFAULT_CONFIG, now: NOW });

    assert.equal(rightPlan.transitions.has("a"), false);
    assert.equal(leftPlan.transitions.has("a"), true);
  });
});


it("separates cache plans for source and target confidence", () => {
  const indexed = corpus();
  const config = { ...DEFAULT_CONFIG, now: NOW,
    weights: { ...DEFAULT_WEIGHTS, confidence: true } };
  const source = buildTransitions(indexed, config);
  const target = buildTransitions(indexed, {
    ...config, weights: { ...config.weights, confidenceBasis: "target" },
  });
  assert.notEqual(source, target);
  assert.notDeepEqual(source.transitions.get("a"), target.transitions.get("a"));
});

it("keys the utility cache on its numeric parameters", () => {
  const indexed = corpus();
  const config = { ...DEFAULT_CONFIG, now: NOW,
    weights: { ...DEFAULT_WEIGHTS, utility: true, utilityGain: 0.5 } };
  const first = buildTransitions(indexed, config);
  const second = buildTransitions(indexed, { ...config, weights: { ...config.weights, utilityGain: 1 } });
  assert.notEqual(first, second);
});
