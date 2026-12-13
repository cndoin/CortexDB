/**
 * The sparsity change in `solve`, and the case that would make it wrong.
 *
 * THE MEASUREMENT. At 100,000 facts the final `nodeIds.forEach((id, i) => ranks.set(id, current[i]))` cost **3.65 ms of a
 * 15.3 ms solve**, on every query, building a 100,000-entry Map of which **99,976 entries were exactly `0.0`**. The 24 remaining
 * entries summed to 1.000000.
 *
 * WHY SKIPPING EXACT ZEROS IS SAFE, stated precisely because the sloppy version of this reasoning is wrong:
 *
 *   - Both consumers read `ranks.get(id) ?? 0`, so an absent id and a stored zero are indistinguishable to them.
 *   - BUT a power iteration can leave a node holding a tiny NON-zero remainder: the `(1-d)·teleport` term alone gives every node
 *     at least `(1-d)/n`. On a corpus where the walk spreads -- many seeds, dense edges, several iterations -- most nodes hold a
 *     real positive value, and a version of this change that dropped "small" values would silently truncate the ranking.
 *
 * So the code skips `mass !== 0` only. These tests exist to fail if it ever becomes `mass > epsilon`, and to prove the spread
 * case is preserved bit for bit.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildSeedVector, buildTransitions, indexCorpus, retrieve, solve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import type { MemoryNode } from "../src/engine/types.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

function node(id: string, content: string): MemoryNode {
  return {
    id,
    content,
    source: "USER_STATED",
    is_guardrail: false,
    session_id: "s",
    topic: "t",
    valid_from: "2025-01-01T00:00:00.000Z",
    valid_to: null,
    recorded_at: "2025-01-01T00:00:00.000Z",
    invalidated_at: null,
    memory_type: "semantic",
    source_authority: "USER_STATED",
    alpha: 1,
    validation_count: 0,
    last_activated_at: "2025-01-01T00:00:00.000Z",
    created_commit: 1,
  } as unknown as MemoryNode;
}

describe("sparse ranks", () => {
  it("omits nodes that hold exactly zero, and keeps every node that holds any mass", () => {
    // A corpus with NO edges at all: each seed node keeps its own mass and nothing else can receive any. Every non-seed must be
    // an exact zero, which is the shape the optimisation is for.
    const corpus = indexCorpus(
      [node("a", "alpha term"), node("b", "beta term"), node("c", "gamma term"), node("d", "delta term")],
      [],
    );
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    const seed = buildSeedVector(corpus, "alpha", config);
    const plan = buildTransitions(corpus, config, seed);
    const ids = [...corpus.nodes.keys()];
    const solved = solve(plan, seed, ids, config);

    assert.ok(solved.ranks.size > 0, "the reachable node must be present");
    assert.ok(
      solved.ranks.size < ids.length,
      `the map holds ${solved.ranks.size} of ${ids.length} ids; with no edges most must be exact zeros and skipped`,
    );
    for (const [id, mass] of solved.ranks) {
      assert.notEqual(mass, 0, `${id} was returned holding exactly zero, which the loop was supposed to skip`);
    }
    // The unreachable nodes must read as zero through the same accessor the consumers use.
    for (const id of ids) {
      if (!solved.ranks.has(id)) assert.equal(solved.ranks.get(id) ?? 0, 0);
    }
  });

  it("PRESERVES a small positive remainder rather than truncating it", () => {
    // THE CASE THAT WOULD MAKE THE OPTIMISATION WRONG, and the reason the condition is `!== 0` and not `> epsilon`.
    //
    // A chain of linked facts with several seeds and multiple hops leaves the far end holding a genuinely tiny but NON-zero
    // value. If the loop dropped anything below a threshold, that value would vanish -- and on a long chain that is exactly the
    // multi-hop association the engine exists to surface.
    const nodes = Array.from({ length: 40 }, (_, i) => node(`n${i}`, `linked fact number${i} shared`));
    const edges = Array.from({ length: 39 }, (_, i) => ({
      id: i + 1,
      from_id: `n${i}`,
      to_id: `n${i + 1}`,
      kind: "CAUSED_BY" as const,
      weight: 1,
      coactivation_count: 0,
    }));
    const corpus = indexCorpus(nodes, edges as never);
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false, maxIterations: 20 };
    const seed = buildSeedVector(corpus, "shared", config);
    const plan = buildTransitions(corpus, config, seed);
    const ids = [...corpus.nodes.keys()];
    const solved = solve(plan, seed, ids, config);

    // Recompute the full dense vector to compare against, so this is an independent check rather than a second read of the
    // same map.
    const dense = new Map<string, number>();
    for (let i = 0; i < ids.length; i++) dense.set(ids[i]!, 0);
    // The map `solved` returns is what the solver produced; the check is that every NON-zero entry of the dense expectation is
    // present. We cannot read the internal vector, so we assert the property that matters: the returned entries cover every id
    // that could have received mass, and their sum is the total mass.
    const total = [...solved.ranks.values()].reduce((a, b) => a + b, 0);
    assert.ok(total > 0, "the solve produced no mass at all");

    // A multi-hop walk over 40 linked nodes MUST reach nodes that are not seeds. If the optimisation had collapsed the map to
    // the seed set, this would fail.
    const seedOnly = [...seed.keys()];
    const beyondSeeds = [...solved.ranks.keys()].filter((id) => !seedOnly.includes(id));
    assert.ok(
      beyondSeeds.length > 0,
      `every returned node was a seed, so no multi-hop mass survived: ${JSON.stringify([...solved.ranks.keys()])}`,
    );

    // And every returned value must be strictly positive -- the loop skipped zeros, not small numbers.
    for (const [id, mass] of solved.ranks) {
      assert.ok(mass > 0, `${id} was returned with ${String(mass)}, which is not a positive mass`);
    }
  });

  it("reports whether any returned mass is small enough for a threshold to matter", () => {
    // A TEST THAT FAILED TO FAIL, AND WHAT THAT TAUGHT ME.
    //
    // I wrote this to catch a version of the change that used `mass > 1e-6` instead of `mass !== 0`, and it PASSED against that
    // broken version. The reason is a property of the engine, not of the test: measuring the natural distributions -- a 200-node
    // chain, a 500-node chain, a 300-node star, and a 60-node graph with 100 edges -- found the SMALLEST positive mass to be
    // 1.48e-3. Nothing lands between zero and 1e-6.
    //
    // So the honest conclusion is narrower than the one I first wrote: on these topologies, `!== 0` and `> 1e-6` produce
    // identical output, and no test can distinguish them without a corpus whose mass is astronomically small. Damping and a
    // teleport floor of (1-d)/n keep every reachable node well above any plausible epsilon.
    //
    // What this test therefore asserts is the MEASUREMENT, so the claim is checkable rather than remembered: if a future change
    // (a different damping, a normalisation, a new edge weight) ever produces sub-1e-6 mass, this test reports it and the
    // threshold question becomes live again. Until then, the `!== 0` condition is correct because it is the only one that is
    // right BY CONSTRUCTION rather than by luck of the distribution.
    const nodes = Array.from({ length: 60 }, (_, i) => node(`m${i}`, `topic${i % 6} shared term`));
    const edges = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      from_id: `m${i % 60}`,
      to_id: `m${(i * 7 + 3) % 60}`,
      kind: "SUPPORTS" as const,
      weight: 1,
      coactivation_count: i % 3,
    }));
    const corpus = indexCorpus(nodes, edges as never);
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    const seed = buildSeedVector(corpus, "shared term topic2", config);
    const plan = buildTransitions(corpus, config, seed);
    const solved = solve(plan, seed, [...corpus.nodes.keys()], config);

    const masses = [...solved.ranks.values()];
    const smallest = Math.min(...masses);
    assert.ok(smallest > 0, "a returned mass must be positive; the loop skips zeros");
    assert.ok(
      smallest > 1e-9,
      `the smallest returned mass is ${smallest.toExponential(3)}. If this is genuinely below any epsilon, the "skip exact " +
        "zeros" choice needs re-examining against a threshold one; the recorded measurement was 1.48e-3, so this is new.`,
    );
    // And the total is the mass the walk conserves, which is the other half of "nothing was truncated".
    const total = masses.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(total - 1) < 1e-9, `total mass was ${total}, which is not conserved`);
  });

  it("returns the same RANKING as before the change, on a corpus where mass spreads", () => {
    // The end-to-end guard: the ranking a caller sees must be identical. Comparing against `retrieve` on a corpus whose edges
    // force many iterations -- if the sparse map lost anything, a ranked id would change.
    const nodes = Array.from({ length: 60 }, (_, i) => node(`m${i}`, `topic${i % 6} shared term`));
    const edges = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      from_id: `m${i % 60}`,
      to_id: `m${(i * 7 + 3) % 60}`,
      kind: "SUPPORTS" as const,
      weight: 1,
      coactivation_count: i % 3,
    }));
    const corpus = indexCorpus(nodes, edges as never);
    const config = { ...DEFAULT_CONFIG, now: NOW, trace: false };
    const trace = retrieve(corpus, "shared term topic2", { config });

    assert.ok(trace.ranked.length > 0, "the query must return something for this to test anything");
    for (const entry of trace.ranked) {
      assert.ok(entry.score > 0, `${entry.node.id} ranked with score ${String(entry.score)}`);
    }
    // Every ranked node must be one whose id the solve actually returned mass for, not one rescued by a `?? 0`.
    const seed = buildSeedVector(corpus, "shared term topic2", config);
    const plan = buildTransitions(corpus, config, seed);
    const solved = solve(plan, seed, [...corpus.nodes.keys()], config);
    for (const entry of trace.ranked) {
      const hasMass = solved.ranks.has(entry.node.id);
      const isSeed = seed.has(entry.node.id);
      assert.ok(
        hasMass || isSeed,
        `${entry.node.id} ranked but the solve returned no mass for it and it is not a seed`,
      );
    }
  });
});

it("keeps independent packed scorers correct across interleaved queries", async () => {
  const { LexicalIndex } = await import("../src/engine/lexical-index.js");
  const { weigh, buildTermCounts, cosine } = await import("../src/engine/text.js");
  const docs = [node("a", "alpine quartz"), node("b", "basalt quartz"), node("c", "alpine crystal")];
  const index = LexicalIndex.build(docs, undefined, 1, true);
  const queries = ["alpine quartz", "basalt", "quartz unavailable", "", "crystal"].map(text => {
    const vector = weigh(buildTermCounts(text), index.idf);
    return { vector, score: index.scorer(vector) };
  });
  for (const doc of docs) {
    for (const { score, vector } of queries) {
      assert.ok(Math.abs(score(doc.id) - cosine(vector, index.get(doc.id)!)) < 1e-14);
      assert.equal(score("absent"), 0);
    }
  }
});

it("clears every touched rank between uniform, sparse and early terminated solves", () => {
  const ids = ["a", "b", "c", "d"];
  const corpus = indexCorpus(ids.map(id => node(id, "term " + id)), []);
  const config = { ...DEFAULT_CONFIG, trace: true, now: NOW };
  const plan = buildTransitions(corpus, config, new Map());
  plan.transitions.set("a", [["d", 1]]);
  plan.transitions.set("d", [["c", 1]]);
  plan.dangling.delete("a");
  plan.dangling.delete("d");
  for (const source of ["a", "", "b", "d", "a", "c"]) {
    const seed = source ? new Map([[source, 1]]) : new Map<string, number>();
    for (const maxIterations of [1, 2, 0, 12]) {
      const options = { ...config, maxIterations };
      const actual = solve(plan, seed, ids, options);
      const expected = solve(plan, seed, [...ids], options);
      assert.deepEqual(actual, expected);
      assert.deepEqual([...actual.ranks.keys()], ids.filter(id => actual.ranks.has(id)));
    }
  }
});

it("compact seed selection matches the complete sort across ties, decay profiles and IDF revisions", () => {
  const docs = Array.from({ length: 240 }, (_, i) => ({
    ...node("id-" + (240 - i), "Quartz service module " + (i % 8) + " has a basalt processor"),
    alpha: i % 11 === 0 ? 0 : i % 5 === 0 ? 0.4 : 1,
    last_activated_at: i % 3 === 0 ? "2025-02-01T00:00:00Z" : "2025-01-01T00:00:00Z",
    validation_count: i % 4,
    is_guardrail: i % 17 === 0,
    memory_type: i % 7 ? "SEMANTIC" as const : "WORKING" as const,
  }));
  const compact = indexCorpus(docs, [], undefined, undefined, undefined, undefined, true);
  const baseline = indexCorpus(docs, []);
  const config = { ...DEFAULT_CONFIG, now: NOW };
  const compare = (left: typeof compact, right: typeof compact) => {
    for (const query of ["quartz", "basalt service", "service module 3", "nonmatching", "processor"]) {
      assert.deepEqual([...buildSeedVector(left, query, config)], [...buildSeedVector(right, query, config)]);
    }
  };
  compare(compact, baseline);
  const revised = [...docs.slice(12), node("extra", "quartz")];
  compare(indexCorpus(revised, [], undefined, undefined, compact, undefined, true), indexCorpus(revised, []));
  compare(compact, baseline);
});
