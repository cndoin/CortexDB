/**
 * TC-SynPPR 2.0 tests (module 03): the weight matrix, the exact reference solver, local
 * propagation, and the error bound.
 *
 * The equivalence test between the iterative and exact solvers is the load-bearing one. Every
 * reported ranking comes from the iteration, and without a reference there is no way to say
 * whether the iteration stopped near the answer or merely stopped. Where the two disagree beyond
 * tolerance, this says so instead of picking the friendlier number.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildTransitions,
  buildSeedVector,
  errorBound,
  indexCorpus,
  localSubgraph,
  retrieve,
  solve,
  solveExact,
} from "../src/engine/tc-synppr.js";
import {
  ABLATABLE_FACTORS,
  DEFAULT_WEIGHTS,
  FULL_WEIGHTS,
  basisOf,
  confidenceFactor,
  edgeWeight,
  normaliseRow,
  onlyFactor,
  relevanceFactor,
  temporalFactor,
  utilityFactor,
  withoutFactor,
} from "../src/engine/weights.js";
import { DEFAULT_CONFIG, type MemoryEdge, type MemoryNode } from "../src/engine/types.js";
import { makeNode } from "../src/engine/node.js";

const NOW = Date.parse("2026-01-02T00:00:00Z");
const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };

function edge(from: string, to: string, kind: MemoryEdge["kind"] = "CAUSED_BY", weight = 1, coactivation = 0): MemoryEdge {
  return { id: 0, from_id: from, to_id: to, kind, weight, coactivation_count: coactivation };
}

describe("row normalisation", () => {
  it("produces probabilities that sum to one", () => {
    const row = normaliseRow([["a", 2], ["b", 3], ["c", 5]]);
    const total = row.reduce((sum, [, p]) => sum + p, 0);
    assert.ok(Math.abs(total - 1) < 1e-12, `expected 1, got ${total}`);
    assert.deepEqual(row.map(([id]) => id), ["a", "b", "c"]);
  });

  it("orders equal weights by id, so insertion order cannot change the answer", () => {
    assert.deepEqual(normaliseRow([["c", 1], ["a", 1], ["b", 1]]).map(([id]) => id), ["a", "b", "c"]);
  });

  it("returns an empty row when every weight is zero or non-finite", () => {
    assert.deepEqual(normaliseRow([["a", 0], ["b", Number.NaN], ["c", Number.POSITIVE_INFINITY]]), []);
  });
});

describe("evidence confidence (C)", () => {
  it("weights a stated fact above an inferred one", () => {
    const stated = makeNode({ id: "s", alpha: 1 });
    const inferred = makeNode({ id: "i", alpha: 0.6 });
    assert.equal(confidenceFactor(stated, { ...DEFAULT_WEIGHTS, confidence: true }), 1);
    assert.equal(confidenceFactor(inferred, { ...DEFAULT_WEIGHTS, confidence: true }), 0.6);
  });

  it("sharpens the penalty below the midpoint when the exponent is raised", () => {
    // The point of the exponent: a fabricated fact sits at the bottom of the range and the
    // difference between 0.6 and 0.36 is where the suppression has to happen.
    const inferred = makeNode({ id: "i", alpha: 0.6 });
    const linear = confidenceFactor(inferred, { ...DEFAULT_WEIGHTS, confidenceExponent: 1 });
    const squared = confidenceFactor(inferred, { ...DEFAULT_WEIGHTS, confidenceExponent: 2 });
    assert.ok(squared < linear);
    assert.ok(Math.abs(squared - 0.36) < 1e-12);
  });

  it("clamps a malformed alpha instead of propagating NaN", () => {
    const broken = makeNode({ id: "b", alpha: Number.NaN });
    const value = confidenceFactor(broken, DEFAULT_WEIGHTS);
    assert.ok(Number.isFinite(value));
    assert.equal(value, 0);
  });
});

describe("query relevance (R)", () => {
  it("is 1 when the query did not reach either end", () => {
    assert.equal(relevanceFactor("a", "b", new Map([["z", 1]]), 1), 1);
  });

  it("rises for an edge the query reached, and uses the maximum of its ends", () => {
    // An edge from a reached node to an unreached one must stay worth following: that is what
    // multi-hop means. Summing the ends would also make a hub out of two unrelated endpoints.
    const mass = new Map([["a", 0.4]]);
    const outbound = relevanceFactor("a", "b", mass, 1);
    const unreached = relevanceFactor("b", "c", mass, 1);
    assert.ok(outbound > unreached);
    assert.equal(unreached, 1);
  });

  it("is 1 when no relevance signal was supplied", () => {
    assert.equal(relevanceFactor("a", "b", undefined, 1), 1);
    assert.equal(relevanceFactor("a", "b", new Map(), 1), 1);
  });
});

describe("temporal applicability (T)", () => {
  it("zeroes an edge into a fact that is not true now", () => {
    const source = makeNode({ id: "s" });
    const future = makeNode({ id: "f", valid_from: "2030-01-01T00:00:00.000Z" });
    assert.equal(
      temporalFactor(edge("s", "f"), source, future, NOW, { ...DEFAULT_WEIGHTS, temporal: true }),
      0,
    );
  });

  it("decays an edge from an inactive source without zeroing it", () => {
    const fresh = makeNode({ id: "s", last_activated_at: new Date(NOW).toISOString() });
    const old = makeNode({ id: "o", last_activated_at: "2025-01-01T00:00:00.000Z" });
    const target = makeNode({ id: "t" });
    const weights = { ...DEFAULT_WEIGHTS, temporal: true, temporalHalfLifeSeconds: 30 * 24 * 3600 };

    const freshFactor = temporalFactor(edge("s", "t"), fresh, target, NOW, weights);
    const oldFactor = temporalFactor(edge("o", "t"), old, target, NOW, weights);
    assert.ok(oldFactor < freshFactor);
    // Age is not the same as wrong: a stale edge still contributes, down to a quarter.
    assert.ok(oldFactor >= 0.25);
  });
});

describe("learned utility (U)", () => {
  it("saturates instead of growing without bound", () => {
    const one = utilityFactor(edge("a", "b", "SUPPORTS", 1, 1), { ...DEFAULT_WEIGHTS, utility: true });
    const eight = utilityFactor(edge("a", "b", "SUPPORTS", 1, 8), { ...DEFAULT_WEIGHTS, utility: true });
    const eighty = utilityFactor(edge("a", "b", "SUPPORTS", 1, 80), { ...DEFAULT_WEIGHTS, utility: true });
    assert.ok(one > 1);
    assert.ok(eight > one);
    // Past saturation the cap holds: one pathway cannot run away with the graph.
    assert.equal(eighty, eight);
    assert.ok(eighty <= DEFAULT_WEIGHTS.maxUtility);
  });
});

describe("the composed weight", () => {
  it("multiplies the five factors exactly", () => {
    const nodes = new Map([
      ["a", makeNode({ id: "a", alpha: 1, last_activated_at: new Date(NOW).toISOString() })],
      ["b", makeNode({ id: "b" })],
    ]);
    const parts = edgeWeight(
      edge("a", "b", "CONSTRAINED_BY", 1, 4),
      { now: NOW, nodes, queryMass: new Map([["a", 0.5]]), relevanceGain: 1 },
      { ...FULL_WEIGHTS, temporalHalfLifeSeconds: 0 },
    );
    assert.equal(parts.phi, 1.5);
    assert.equal(parts.confidence, 1);
    assert.equal(parts.relevance, 1.5);
    assert.equal(parts.temporal, 1);
    assert.ok(parts.utility > 1);
    const expected = parts.phi * parts.confidence * parts.relevance * parts.temporal * parts.utility;
    assert.ok(Math.abs(parts.total - expected) < 1e-12);
  });

  it("reduces to the v1 matrix when every factor is off", () => {
    // The ablation control must BE the old behaviour, not merely resemble it: φ stays on, and the
    // four new factors are off.
    const corpus = indexCorpus(
      [makeNode({ id: "a" }), makeNode({ id: "b" }), makeNode({ id: "c" })],
      [edge("a", "b", "CONSTRAINED_BY", 3), edge("a", "c", "SUPPORTS", 1)],
    );
    const plan = buildTransitions(corpus, config);
    const row = plan.transitions.get("a")!;
    // φ 1.5 vs 1.0, weights 3 and 1 -> 4.5 and 1, normalised.
    const expected = 4.5 / 5.5;
    assert.ok(Math.abs(row.find(([id]) => id === "b")![1] - expected) < 1e-12);
    // And no breakdown is recorded on the v1 path: it would be four 1.0s per edge.
    assert.equal(plan.breakdown, undefined);
  });
});

describe("ablation configuration", () => {
  it("has a control that keeps φ and turns the four new factors off", () => {
    const control = basisOf(FULL_WEIGHTS);
    assert.equal(control.typeWeight, true, "the control must be the v1 matrix, not uniform weights");
    for (const factor of ABLATABLE_FACTORS) {
      if (factor === "typeWeight") continue;
      assert.equal(control[factor], false, `${factor} must be off in the control`);
    }
  });

  it("switches exactly one new factor per single-factor run", () => {
    for (const factor of ABLATABLE_FACTORS) {
      const single = onlyFactor(FULL_WEIGHTS, factor);
      const enabled = ABLATABLE_FACTORS.filter((name) => single[name] && name !== "typeWeight");
      // typeWeight is on in the basis, so enabling it is a no-op and the check must allow it.
      assert.ok(enabled.length <= 1, `${factor} produced ${enabled.length} enabled factors`);
      if (factor !== "typeWeight") assert.deepEqual(enabled, [factor]);
    }
  });

  it("removes exactly one new factor from the full configuration", () => {
    // `withoutFactor` composes with its argument, so the ablation holds everything else on: this is
    // "what does the full matrix lose without this factor", not "what does φ alone gain from it".
    for (const factor of ABLATABLE_FACTORS) {
      const reduced = withoutFactor(FULL_WEIGHTS, factor);
      const disabled = ABLATABLE_FACTORS.filter((name) => !reduced[name]);
      assert.deepEqual(disabled, [factor]);
    }
  });
});

describe("iterative and exact solvers agree", () => {
  function graph() {
    return indexCorpus(
      [
        makeNode({ id: "a" }),
        makeNode({ id: "b" }),
        makeNode({ id: "c" }),
        makeNode({ id: "d" }),
        makeNode({ id: "sink" }),
      ],
      [
        edge("a", "b"),
        edge("b", "c"),
        edge("c", "d"),
        edge("a", "c", "SUPPORTS"),
        // `sink` has no outgoing edges: this is the dangling case the two solvers must treat
        // identically, and where a naive implementation of either one drops mass.
      ],
    );
  }

  it("produces the same stationary distribution to 1e-6", () => {
    const corpus = graph();
    const plan = buildTransitions(corpus, config);
    const ids = [...corpus.nodes.keys()];
    const seed = new Map([["a", 1]]);

    const iterative = solve(plan, seed, ids, { ...config, tolerance: 1e-12, maxIterations: 500 });
    const exact = solveExact(plan, seed, ids, config);

    for (const id of ids) {
      const difference = Math.abs((iterative.ranks.get(id) ?? 0) - (exact.ranks.get(id) ?? 0));
      assert.ok(
        difference < 1e-6,
        `${id}: iterative ${iterative.ranks.get(id)} vs exact ${exact.ranks.get(id)} (diff ${difference})`,
      );
    }
  });

  it("agrees on the ranking order, not only on the values", () => {
    const corpus = graph();
    const plan = buildTransitions(corpus, config);
    const ids = [...corpus.nodes.keys()];
    const seed = new Map([["a", 0.7], ["b", 0.3]]);

    const order = (ranks: Map<string, number>) =>
      [...ranks.entries()].sort((x, y) => (y[1] !== x[1] ? y[1] - x[1] : x[0].localeCompare(y[0]))).map(([id]) => id);

    assert.deepEqual(
      order(solve(plan, seed, ids, { ...config, tolerance: 1e-14, maxIterations: 1000 }).ranks),
      order(solveExact(plan, seed, ids, config).ranks),
    );
  });

  it("keeps total mass at 1 after every iteration", () => {
    // The dangling-mass accounting, asserted rather than assumed: dropping it would make the
    // residual shrink for the wrong reason and the "converged" flag meaningless.
    const corpus = graph();
    const plan = buildTransitions(corpus, config);
    const ids = [...corpus.nodes.keys()];
    const result = solve(plan, new Map([["a", 1]]), ids, { ...config, trace: true });
    assert.ok(result.frames.length > 0);
    for (const frame of result.frames) {
      assert.ok(Math.abs(frame.mass - 1) < 1e-9, `iteration ${frame.iteration} mass ${frame.mass}`);
    }
  });

  it("is deterministic across repeated solves", () => {
    const corpus = graph();
    const seed = new Map([["a", 1]]);
    const first = solve(buildTransitions(corpus, config), seed, [...corpus.nodes.keys()], config);
    const second = solve(buildTransitions(corpus, config), seed, [...corpus.nodes.keys()], config);
    for (const [id, value] of first.ranks) {
      assert.equal(second.ranks.get(id), value);
    }
  });
});

describe("error bound", () => {
  it("shrinks with the iteration count", () => {
    const bound = (k: number) => errorBound(k, { ...DEFAULT_CONFIG, damping: 0.85 }, 1);
    assert.ok(bound(10) < bound(5));
    assert.ok(bound(20) < bound(10));
  });

  it("shrinks faster when the matrix contracts", () => {
    assert.ok(errorBound(10, DEFAULT_CONFIG, 0.5) < errorBound(10, DEFAULT_CONFIG, 1));
  });

  it("is reported by retrieval so a caller can judge the answer", () => {
    const corpus = indexCorpus(
      [makeNode({ id: "a", content: "alpha " }), makeNode({ id: "b", content: "alpha beta" })],
      [edge("a", "b")],
    );
    const trace = retrieve(corpus, "alpha", { config: { ...config, topK: 5 } });
    assert.ok(typeof trace.errorBound === "number" && trace.errorBound! > 0);
    assert.ok(trace.errorBound! < 1, "the bound must be meaningful, not a trivial upper bound");
  });
});

describe("local propagation", () => {
  it("bounded by maxHops", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((id) => makeNode({ id, content: id }));
    const corpus = indexCorpus(nodes, [
      edge("a", "b"), edge("b", "c"), edge("c", "d"), edge("d", "e"),
    ]);
    const oneHop = localSubgraph(corpus, ["a"], { maxHops: 1, maxNodes: 100 });
    assert.deepEqual([...oneHop.ids].sort(), ["a", "b"]);

    const threeHops = localSubgraph(corpus, ["a"], { maxHops: 3, maxNodes: 100 });
    assert.deepEqual([...threeHops.ids].sort(), ["a", "b", "c", "d"]);
  });

  it("bounded by maxNodes", () => {
    const nodes = Array.from({ length: 20 }, (_, i) => makeNode({ id: `n${i}`, content: `node ${i}` }));
    const edges = nodes.map((node, i) => edge(node.id, `n${(i + 1) % 20}`));
    const corpus = indexCorpus(nodes, edges);
    const sub = localSubgraph(corpus, ["n0"], { maxHops: 100, maxNodes: 5 });
    assert.equal(sub.ids.length, 5);
  });

  it("follows incoming edges too, so a symptom can reach its cause", () => {
    const nodes = [makeNode({ id: "symptom" }), makeNode({ id: "cause" }), makeNode({ id: "unrelated" })];
    // The edge points cause -> symptom. A walk that only followed outgoing edges would never
    // reach the cause from the symptom, which is the direction a query actually names.
    const corpus = indexCorpus(nodes, [edge("cause", "symptom")]);
    const sub = localSubgraph(corpus, ["symptom"], { maxHops: 1, maxNodes: 10 });
    assert.ok(sub.ids.includes("cause"));
  });

  it("includes forced nodes at hop 0", () => {
    const nodes = [makeNode({ id: "seed" }), makeNode({ id: "far" })];
    const corpus = indexCorpus(nodes, []);
    const sub = localSubgraph(corpus, ["seed"], { maxHops: 0, maxNodes: 10, include: ["far"] });
    assert.deepEqual([...sub.ids].sort(), ["far", "seed"]);
  });

  it("is deterministic", () => {
    const nodes = Array.from({ length: 12 }, (_, i) => makeNode({ id: `n${i}`, content: `node ${i}` }));
    const edges = [
      edge("n0", "n1"), edge("n0", "n2"), edge("n1", "n3"),
      edge("n2", "n4"), edge("n3", "n5"), edge("n4", "n6"),
    ];
    const corpus = indexCorpus(nodes, edges);
    const first = localSubgraph(corpus, ["n0"], { maxHops: 3, maxNodes: 100 });
    const second = localSubgraph(corpus, ["n0"], { maxHops: 3, maxNodes: 100 });
    assert.deepEqual(first.ids, second.ids);
  });

  it("retrieval over a local subgraph still finds a two-hop answer", () => {
    const nodes = [
      makeNode({ id: "root", content: "checkout latency spiked after the deploy", topic: "t" }),
      makeNode({ id: "mid", content: "the ledger writer held a lock", topic: "t" }),
      makeNode({ id: "answer", content: "resolved by adding an idempotency key", topic: "t" }),
      makeNode({ id: "noise", content: "unrelated reporting job ran on schedule", topic: "n" }),
    ];
    const corpus = indexCorpus(nodes, [
      edge("root", "mid", "CAUSED_BY"),
      edge("mid", "answer", "CAUSED_BY"),
    ]);
    const global = retrieve(corpus, "checkout latency", { config: { ...config, topK: 10 } });
    const local = retrieve(corpus, "checkout latency", {
      config: { ...config, topK: 10, local: { maxHops: 3, maxNodes: 50 } },
    });
    const localIds = local.ranked.map((entry) => entry.node.id);
    assert.ok(localIds.includes("answer"), `local walk must still reach the answer: ${localIds}`);
    // The unrelated node is outside the subgraph, so local propagation cannot rank it.
    assert.equal(localIds.includes("noise"), false);
    assert.ok(global.ranked.length >= local.ranked.length);
    assert.ok(local.local && local.local.nodes < corpus.nodes.size);
  });
});

describe("full matrix does not regress the frozen ranking", () => {
  function corpusAware() {
    const nodes = [
      makeNode({ id: "q", content: "where does the events bucket store records", topic: "mig" }),
      // The superseded fact is properly closed on BOTH clocks, which is what a real supersession
      // does. An edge alone would leave it true and current, and returning it would then be correct:
      // the engine must not invent an invalidation the data never recorded.
      makeNode({
        id: "old",
        content: "records are written to the events bucket",
        topic: "mig",
        valid_from: "2026-01-01T00:00:00.000Z",
        valid_to: "2026-01-01T06:00:00.000Z",
        invalidated_at: "2026-01-01T06:00:00.000Z",
      }),
      makeNode({
        id: "new",
        content: "records are written to the audit stream",
        topic: "mig",
        valid_from: "2026-01-01T06:00:00.000Z",
      }),
      makeNode({ id: "rule", content: "never migrate without a verified backup", topic: "ops", is_guardrail: true, alpha: 1, source_authority: "USER_STATED" }),
      makeNode({ id: "noise", content: "the reporting job reported sixty requests", topic: "noise" }),
    ];
    const edges = [
      edge("old", "new", "REPLACED_BY", 2),
      edge("rule", "new", "CONSTRAINED_BY"),
    ];
    return indexCorpus(nodes, edges);
  }

  it("returns the live fact for stale vocabulary with the full matrix enabled", () => {
    const corpus = corpusAware();
    const trace = retrieve(corpus, "events bucket records", {
      config: { ...config, topK: 5, weights: FULL_WEIGHTS },
    });
    const ids = trace.ranked.map((entry) => entry.node.id);
    assert.ok(ids.includes("new"), `expected the live fact, got ${ids}`);
    assert.equal(ids.includes("old"), false, "a superseded fact must never be returned");
  });

  it("reports the factor breakdown for the inspector", () => {
    const corpus = corpusAware();
    const plan = buildTransitions(corpus, { ...config, weights: FULL_WEIGHTS }, new Map([["q", 1]]));
    assert.ok(plan.breakdown && plan.breakdown.size > 0);
    const entry = [...plan.breakdown!.entries()][0][1];
    assert.ok(entry.phi > 0 && entry.confidence > 0 && entry.relevance > 0 && entry.temporal > 0 && entry.utility > 0);
  });
});


it("includes seed and explicit inclusion nodes within a positive local node cap", () => {
  const nodes = ["a", "b", "c", "d"].map(id => makeNode({ id, content: `fact ${id}` }));
  const corpus = indexCorpus(nodes, []);
  const local = localSubgraph(corpus, ["c", "b", "a"], { maxHops: 3, maxNodes: 2, include: ["d"] });
  assert.deepEqual(local.ids, ["a", "b"]);
  assert.deepEqual(local.byHop, [0, 0]);
});
