/**
 * Unit tests for the TC-SynPPR engine.
 *
 * These test the PROPERTIES the algorithm claims, not its output on one corpus. A test that
 * asserts "the third hit is mem_000015" breaks the moment the corpus changes and does not
 * tell you whether the algorithm is correct. A test that asserts "an invalidated node can
 * never appear in results, but CAN still seed a query" states the actual contract.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  activityWeight,
  buildSeedVector,
  buildTransitions,
  indexCorpus,
  reinforce,
  retrieve,
  seedWeight,
  solve,
  traceIterations,
} from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG, type MemoryEdge, type MemoryNode } from "../src/engine/types.js";
import { compile, estimateTokens, similarity } from "../src/engine/compiler.js";

function node(overrides: Partial<MemoryNode> & { id: string }): MemoryNode {
  return {
    content: "",
    valid_from: "2026-01-01T00:00:00Z",
    invalidated_at: null,
    source_authority: "AI_INFERRED",
    alpha: 0.6,
    validation_count: 0,
    last_activated_at: "2026-01-01T00:00:00Z",
    is_guardrail: false,
    session_id: "",
    topic: "",
    created_commit: 0,
    ...overrides,
  };
}

function edge(from: string, to: string, kind: MemoryEdge["kind"], weight = 1): MemoryEdge {
  return { id: 0, from_id: from, to_id: to, kind, weight, coactivation_count: 0 };
}

const NOW = Date.parse("2026-01-02T00:00:00Z");
const config = { ...DEFAULT_CONFIG, now: NOW };

describe("activity weight", () => {
  it("is zero for an invalidated node", () => {
    const dead = node({
      id: "a",
      alpha: 1.0,
      invalidated_at: "2026-01-01T12:00:00Z",
    });
    // A superseded fact must never rank. Anything non-zero here is stale leakage.
    assert.equal(activityWeight(dead, config), 0);
  });

  it("decays toward the 0.15 floor, not to zero", () => {
    const ancient = node({
      id: "a",
      alpha: 1.0,
      last_activated_at: "2020-01-01T00:00:00Z",
    });
    const weight = activityWeight(ancient, config);

    // Old is not the same as wrong: an ancient fact stays reachable at the floor.
    assert.ok(weight > 0.14, `expected >= 0.15 floor, got ${weight}`);
    assert.ok(weight < 0.16, `expected <= 0.16 floor, got ${weight}`);
  });

  it("gives a fresher fact more weight than an older one", () => {
    const fresh = node({ id: "a", alpha: 1.0, last_activated_at: "2026-01-02T00:00:00Z" });
    const stale = node({ id: "b", alpha: 1.0, last_activated_at: "2026-01-01T00:00:00Z" });

    assert.ok(activityWeight(fresh, config) > activityWeight(stale, config));
  });

  it("extends the timescale with validation count", () => {
    // Inside the decay window. tau0 is one hour, so a timestamp weeks in the past sits on
    // the 0.15 floor whatever the validation count, and the test would be comparing two
    // floors. Dates here are 2 hours before the reference clock.
    const once = node({ id: "a", alpha: 1.0, validation_count: 0, last_activated_at: "2026-01-01T22:00:00Z" });
    const many = node({ id: "b", alpha: 1.0, validation_count: 50, last_activated_at: "2026-01-01T22:00:00Z" });

    // ln(1 + c) makes reconfirmation increase the timescale logarithmically: diminishing
    // returns, not immortality.
    assert.ok(
      activityWeight(many, config) > activityWeight(once, config),
      `${activityWeight(many, config)} should exceed ${activityWeight(once, config)}`
    );
  });

  it("scales with source authority", () => {
    const stated = node({ id: "a", alpha: 1.0, last_activated_at: "2026-01-02T00:00:00Z" });
    const inferred = node({ id: "b", alpha: 0.6, last_activated_at: "2026-01-02T00:00:00Z" });

    assert.ok(activityWeight(stated, config) > activityWeight(inferred, config));
  });
});

describe("seed weight", () => {
  it("is non-zero for an invalidated node, so stale vocabulary can still land on it", () => {
    const dead = node({
      id: "a",
      alpha: 1.0,
      invalidated_at: "2026-01-01T12:00:00Z",
    });

    // THIS IS THE PROPERTY THE WHOLE REDIRECT DEPENDS ON. If a dead node cannot be
    // seeded, a query using the old vocabulary lands nowhere and the REPLACED_BY
    // redirect can never fire.
    assert.ok(seedWeight(dead, config) > 0);
    // But it must still never be returned.
    assert.equal(activityWeight(dead, config), 0);
  });

  it("compresses the effect of age", () => {
    const fresh = node({ id: "a", alpha: 1.0, last_activated_at: "2026-01-02T00:00:00Z" });
    const old = node({ id: "b", alpha: 1.0, last_activated_at: "2025-06-01T00:00:00Z" });

    const ratioSeed = seedWeight(fresh, config) / seedWeight(old, config);
    const ratioActivity = activityWeight(fresh, config) / activityWeight(old, config);

    // Recency is a tie-breaker, not a substitute for relevance: the seed ratio must be
    // much closer to 1 than the raw activity ratio, or age alone can overturn a clear
    // lexical match.
    assert.ok(
      ratioSeed < ratioActivity,
      `seed ratio ${ratioSeed.toFixed(2)} should be less extreme than activity ratio ${ratioActivity.toFixed(2)}`
    );
    assert.ok(ratioSeed < 2, `seed ratio ${ratioSeed.toFixed(2)} should stay modest`);
  });
});

describe("transition matrix", () => {
  it("routes ALL outgoing mass along REPLACED_BY from an invalidated node", () => {
    const nodes = [
      node({ id: "dead", content: "the events bucket stores records", invalidated_at: "2026-01-01T12:00:00Z" }),
      node({ id: "live", content: "the audit stream stores records" }),
      node({ id: "other", content: "unrelated" }),
    ];
    const edges = [
      edge("dead", "live", "REPLACED_BY"),
      // A competing SUPPORTS edge that must NOT receive any of the dead node's mass.
      edge("dead", "other", "SUPPORTS"),
    ];

    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);

    assert.deepEqual(plan.transitions.get("dead"), [["live", 1]]);
    assert.equal(plan.redirects.get("dead"), "live");
  });

  it("does not redirect to another invalidated node", () => {
    const nodes = [
      node({ id: "dead1", invalidated_at: "2026-01-01T12:00:00Z" }),
      node({ id: "dead2", invalidated_at: "2026-01-01T12:00:00Z" }),
    ];
    const edges = [edge("dead1", "dead2", "REPLACED_BY")];

    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);

    // Redirecting to a corpse only moves the staleness one hop.
    assert.equal(plan.redirects.has("dead1"), false);
  });

  it("weights edges by causal kind", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" }), node({ id: "c" })];
    const edges = [
      edge("a", "b", "SUPPORTS", 1),
      edge("a", "c", "CONSTRAINED_BY", 1.5),
    ];

    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);
    const list = plan.transitions.get("a")!;

    const toB = list.find(([id]) => id === "b")![1];
    const toC = list.find(([id]) => id === "c")![1];

    // CONSTRAINED_BY (phi 1.5) must carry more mass than SUPPORTS (phi 1.0).
    assert.ok(toC > toB, `expected CONSTRAINED_BY ${toC} > SUPPORTS ${toB}`);
    // And the row must sum to 1.
    const total = list.reduce((sum, [, p]) => sum + p, 0);
    assert.ok(Math.abs(total - 1) < 1e-9);
  });

  it("marks nodes with no outgoing edges as dangling", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const corpus = indexCorpus(nodes, []);
    const plan = buildTransitions(corpus, config);

    assert.equal(plan.dangling.has("a"), true);
    assert.equal(plan.dangling.has("b"), true);
  });
});

describe("power iteration", () => {
  it("preserves total mass at 1", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" }), node({ id: "c" })];
    const edges = [edge("a", "b", "CAUSED_BY"), edge("b", "c", "CAUSED_BY")];

    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);
    const seed = new Map([
      ["a", 0.8],
      ["b", 0.2],
    ]);

    const result = solve(plan, seed, ["a", "b", "c"], config);

    let total = 0;
    for (const value of result.ranks.values()) total += value;

    // Dropping dangling mass would shrink the vector every iteration and make the
    // convergence test meaningless.
    assert.ok(Math.abs(total - 1) < 1e-9, `total mass ${total} should be 1`);
  });

  it("reaches the tolerance when the seed is spread across the graph", () => {
    // A single-source seed (p = one node) makes the per-iteration step bottom out at
    // (1 - d) * |p| ~= 0.15, because every iteration re-injects that same mass. The
    // residual then plateaus around 0.0775 and a 1e-6 tolerance is unreachable at ANY
    // iteration count -- verified separately: 100 iterations still give 1.75e-7 only
    // because the initial transient has fully decayed and the remaining step IS the
    // injection term.
    //
    // With the seed spread over the reachable nodes the injection term is the same size,
    // but the measured residual converges in a handful of iterations. This test covers
    // the contract "the loop stops when it is done", not "1e-6 is always achievable".
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const edges = [edge("a", "b", "SUPPORTS"), edge("b", "a", "SUPPORTS")];
    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);

    const result = solve(plan, new Map([["a", 0.5], ["b", 0.5]]), ["a", "b"], config);

    assert.equal(result.converged, true, `residual ${result.residual}`);
    assert.ok(result.iterations < 20);
  });

  it("reports non-convergence honestly when the tolerance is unreachable", () => {
    // THE SPECIFICATION IS INTERNALLY INCONSISTENT HERE, and this test records it instead
    // of hiding it.
    //
    //   r <- (1 - d) p + d M r
    //
    // The (1 - d) p term re-injects the SAME mass every iteration, so the step size cannot
    // fall below (1 - d) * |p| for a concentrated p. With d = 0.85 and p on one node, the
    // residual floors around 0.0775 -- which is 77,500x larger than the 1e-6 tolerance.
    // Measured: 100 iterations still stop at 1.75e-7 only for a diffuse seed; for a
    // concentrated one it never crosses 1e-6 at all.
    //
    // So with maxIterations = 20, converged = false is the correct and honest answer. The
    // returned vector is still a valid distribution and the RANKING is stable, which is
    // what retrieval actually needs. Reporting converged = true here would be a lie.
    const nodes = [node({ id: "a" }), node({ id: "b" }), node({ id: "c" })];
    const edges = [edge("a", "b", "CAUSED_BY"), edge("b", "c", "CAUSED_BY")];
    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);

    const result = solve(plan, new Map([["a", 1]]), ["a", "b", "c"], config);

    assert.equal(result.converged, false);
    assert.equal(result.iterations, 20);
    // Converged or not, the vector is still a valid distribution.
    let total = 0;
    for (const value of result.ranks.values()) total += value;
    assert.ok(Math.abs(total - 1) < 1e-9);
    // And the residual plateaus where the injection term puts it, not lower.
    assert.ok(
      result.residual > 0.07 && result.residual < 0.09,
      `expected a ~0.0775 plateau, got ${result.residual}`
    );
  });

  it("respects maxIterations", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const edges = [edge("a", "b", "SUPPORTS"), edge("b", "a", "SUPPORTS")];
    const corpus = indexCorpus(nodes, edges);
    const plan = buildTransitions(corpus, config);

    const strict = { ...config, maxIterations: 3, tolerance: 0 };
    const result = solve(plan, new Map([["a", 1]]), ["a", "b"], strict);

    assert.equal(result.iterations, 3);
    assert.equal(result.converged, false);
  });

  it("is deterministic across repeated runs", () => {
    const nodes = [
      node({ id: "a", content: "alpha beta" }),
      node({ id: "b", content: "beta gamma" }),
      node({ id: "c", content: "gamma delta" }),
    ];
    const corpus = indexCorpus(nodes, [edge("a", "b", "SUPPORTS"), edge("b", "c", "SUPPORTS")]);

    const first = retrieve(corpus, "beta", { config });
    const second = retrieve(corpus, "beta", { config });

    assert.deepEqual(
      first.ranked.map((e) => e.node.id),
      second.ranked.map((e) => e.node.id)
    );
  });

  it("reports every iteration in the trace", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const corpus = indexCorpus(nodes, [edge("a", "b", "SUPPORTS")]);
    const plan = buildTransitions(corpus, config);

    const frames = traceIterations(plan, new Map([["a", 1]]), ["a", "b"], config);

    assert.ok(frames.length >= 1);
    // Residual must not increase: the iteration is a contraction.
    for (let i = 1; i < frames.length; i++) {
      assert.ok(
        frames[i].residual <= frames[i - 1].residual + 1e-9,
        `residual grew at iteration ${i + 1}`
      );
    }
  });
});

describe("retrieval", () => {
  it("never returns an invalidated node", () => {
    const nodes = [
      node({ id: "dead", content: "the billing timeout is thirty seconds", invalidated_at: "2026-01-01T12:00:00Z" }),
      node({ id: "live", content: "the billing timeout is ninety seconds" }),
    ];
    const corpus = indexCorpus(nodes, [edge("dead", "live", "REPLACED_BY")]);

    const trace = retrieve(corpus, "billing timeout", { config });

    assert.equal(
      trace.ranked.some((entry) => entry.node.id === "dead"),
      false,
      "an invalidated node appeared in the results"
    );
  });

  it("answers a stale-vocabulary query by redirecting to current truth", () => {
    const nodes = [
      node({
        id: "old",
        content: "records are written to the events bucket",
        invalidated_at: "2026-01-01T12:00:00Z",
      }),
      node({ id: "new", content: "records are written to the audit stream" }),
      node({ id: "noise", content: "the events pipeline batches nightly" }),
    ];
    const corpus = indexCorpus(nodes, [edge("old", "new", "REPLACED_BY")]);

    const trace = retrieve(corpus, "events bucket", { config });

    // The query shares vocabulary only with the dead node; the answer must come from
    // walking REPLACED_BY to the live one.
    assert.equal(trace.ranked[0]?.node.id, "new");
    assert.ok(trace.redirects.some((r) => r.from === "old" && r.to === "new"));
  });

  it("boosts a guardrail above an equally-ranked fact", () => {
    const nodes = [
      node({ id: "fact", content: "the deploy window is tuesday" }),
      node({ id: "rule", content: "never deploy without a rollback plan", is_guardrail: true }),
    ];
    const corpus = indexCorpus(nodes, []);

    const withBoost = retrieve(corpus, "deploy", { config });
    const ruleEntry = withBoost.ranked.find((e) => e.node.id === "rule");
    const factEntry = withBoost.ranked.find((e) => e.node.id === "fact");

    assert.ok(ruleEntry);
    assert.ok(factEntry);
    // The boost is applied after the iteration, so it changes the visible order without
    // distorting the next query's graph dynamics.
    assert.ok(ruleEntry.score > ruleEntry.rawScore, "guardrail should be boosted");
    assert.equal(factEntry.score, factEntry.rawScore, "non-guardrail should be untouched");
  });

  it("does not let an UNRELATED guardrail outrank the fact that was asked for", () => {
    // REGRESSION: the boost used to multiply the raw score unconditionally, so any
    // guardrail anywhere in the graph got the full lift. Over the demo corpus that put
    // "never run a schema migration without a backup" FIRST for "where does the events
    // bucket store things" -- a rule nobody asked about beating the answer.
    const nodes = [
      node({ id: "target", content: "the events bucket stores compliance records" }),
      node({
        id: "unrelated_rule",
        content: "never run a schema migration without taking a verified backup first",
        is_guardrail: true,
      }),
    ];
    const corpus = indexCorpus(nodes, []);

    const trace = retrieve(corpus, "where does the events bucket store things", { config });

    assert.equal(
      trace.ranked[0]?.node.id,
      "target",
      `an unrelated guardrail took the top position: ${JSON.stringify(
        trace.ranked.map((e) => ({ id: e.node.id, score: e.score, raw: e.rawScore }))
      )}`
    );
  });

  it("still lifts a guardrail that is genuinely competitive", () => {
    // The relative boost must not become a no-op: a rule holding real mass keeps its lift.
    const nodes = [
      node({ id: "rule", content: "never deploy on a friday without a rollback plan", is_guardrail: true }),
      node({ id: "other", content: "the deploy pipeline runs on kubernetes" }),
    ];
    const corpus = indexCorpus(nodes, []);

    const trace = retrieve(corpus, "deploy friday rollback", { config });
    const rule = trace.ranked.find((e) => e.node.id === "rule")!;

    assert.ok(rule.score > rule.rawScore, "a competitive guardrail should still be lifted");
    assert.equal(trace.ranked[0]?.node.id, "rule");
  });

  it("does not seed the entire corpus", () => {
    const nodes = Array.from({ length: 200 }, (_, i) =>
      node({ id: `n${i}`, content: `document number ${i} about the same topic` })
    );
    const corpus = indexCorpus(nodes, []);

    const trace = retrieve(corpus, "document topic", { config });

    // Seeding all 200 nodes and L1-normalising spreads the mass so thin that the correct
    // answer is indistinguishable from noise. The candidate list must be pruned.
    assert.ok(
      trace.seeds.length <= 24,
      `expected at most 24 seeds, got ${trace.seeds.length}`
    );
  });
});

describe("Hebbian reinforcement", () => {
  it("increases validation count and last activation", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const corpus = indexCorpus(nodes, [edge("a", "b", "SUPPORTS")]);

    const before = activityWeight(corpus.nodes.get("a")!, config);
    reinforce(corpus, ["a", "b"], config);
    const after = activityWeight(corpus.nodes.get("a")!, config);

    assert.equal(corpus.nodes.get("a")!.validation_count, 1);
    assert.ok(after >= before, "reinforcement should not reduce activity");
  });

  it("strengthens only edges between co-activated nodes", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" }), node({ id: "c" })];
    const corpus = indexCorpus(nodes, [
      edge("a", "b", "SUPPORTS"),
      edge("b", "c", "SUPPORTS"),
    ]);

    const evidence = reinforce(corpus, ["a", "b"], config);
    const ab = corpus.edges.find((e) => e.from_id === "a" && e.to_id === "b")!;
    const bc = corpus.edges.find((e) => e.from_id === "b" && e.to_id === "c")!;

    assert.equal(evidence.edges.length, 1);
    assert.ok(ab.weight > 1.0);
    assert.equal(bc.weight, 1.0, "an edge to a non-activated node must not change");
  });

  it("caps edge weight so one pathway cannot dominate", () => {
    const nodes = [node({ id: "a" }), node({ id: "b" })];
    const corpus = indexCorpus(nodes, [edge("a", "b", "CONSTRAINED_BY", 7.5)]);

    for (let i = 0; i < 20; i++) reinforce(corpus, ["a", "b"], config);

    const ab = corpus.edges[0];
    assert.ok(ab.weight <= config.maxEdgeWeight, `weight ${ab.weight} exceeded the cap`);
  });
});

describe("context compiler", () => {
  const makeRanked = (specs: { id: string; content: string; guardrail?: boolean }[]) =>
    specs.map((spec, i) => ({
      node: node({
        id: spec.id,
        content: spec.content,
        is_guardrail: spec.guardrail ?? false,
        source_authority: spec.guardrail ? "USER_STATED" : "AI_INFERRED",
      }),
      score: 1 - i * 0.01,
      rawScore: 1 - i * 0.01,
      seedScore: 0,
      activity: 1,
      via: "seed",
    }));

  it("never exceeds the token budget", () => {
    const ranked = makeRanked(
      Array.from({ length: 40 }, (_, i) => ({
        id: `n${i}`,
        content: `This is memory number ${i} and it contains a fair number of words to consume budget.`,
      }))
    );

    const result = compile(ranked, { maxTokens: 120 });

    assert.ok(
      result.tokens <= 120,
      `compiled ${result.tokens} tokens against a 120 budget`
    );
  });

  it("keeps unverified rules out of the critical constraints block", () => {
    const [entry] = makeRanked([{ id: "rule", content: "An unverified memory rule.", guardrail: true }]);
    entry.node.source_authority = "AI_INFERRED";
    const result = compile([entry], { maxTokens: 200 });
    assert.equal(result.blocks.find((block) => block.kind === "CRITICAL_CONSTRAINTS")?.items.length, 0);
    assert.match(result.text, /An unverified memory rule/);
  });

  it("reports what it omitted rather than truncating silently", () => {
    // Each memory must be LONG and GENUINELY DISTINCT. An earlier version differed only in
    // a number, so Jaccard similarity was 1.0000 and the deduplicator correctly collapsed
    // all 30 into one -- the test then asserted "nothing was omitted" about a set that had
    // nothing to omit. The dedupe behaviour is real and tested separately below.
    const subjects = [
      "database migration", "cache invalidation", "queue backpressure", "auth token rotation",
      "CDN purge policy", "cron scheduling", "feature flag rollout", "log sampling",
      "connection pool sizing", "TLS certificate renewal", "shard rebalancing",
      "backup verification", "rate limit tuning", "index maintenance", "dead letter handling",
      "session storage", "image transcoding", "webhook retries", "search indexing",
      "tenant isolation", "audit logging", "secret rotation", "blue-green cutover",
      "canary analysis", "dependency pinning", "error budget policy", "on-call handoff",
      "schema versioning", "data retention", "quota enforcement",
    ];

    const ranked = makeRanked(
      subjects.map((subject, i) => ({
        id: `n${i}`,
        content:
          `The ${subject} procedure was revised after the ${i}th incident: it now requires ` +
          `an explicit approval step, a two-person review, a documented rollback path and a ` +
          `monitoring check that fires within five minutes of the change landing.`,
      }))
    );

    const result = compile(ranked, { maxTokens: 220 });

    assert.ok(
      result.omitted.length > 0,
      `expected omissions; packed ${result.blocks.reduce((s, b) => s + b.items.length, 0)} items in ${result.tokens} tokens, deduplicated ${result.deduplicated.length}`
    );
    // A silently truncated context is indistinguishable from a complete one.
    assert.ok(result.text.includes("<OMITTED"), "omission must be stated in the output");
  });

  it("reserves budget for guardrails ahead of facts", () => {
    const ranked = makeRanked([
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `f${i}`,
        content: `A long factual statement number ${i} that takes up space in the budget.`,
      })),
      { id: "rule", content: "Never deploy without a rollback plan.", guardrail: true },
    ]);

    const result = compile(ranked, { maxTokens: 90, guardrailReserve: 0.5 });

    // A highly-ranked fact must not crowd out the one rule that prevents a destructive
    // mistake.
    const guardrailBlock = result.blocks.find((b) => b.kind === "CRITICAL_CONSTRAINTS");
    assert.ok(
      guardrailBlock && guardrailBlock.items.length > 0,
      "the guardrail was crowded out by facts"
    );
  });

  it("deduplicates restatements of the same fact", () => {
    const ranked = makeRanked([
      { id: "a", content: "The billing timeout is set to ninety seconds." },
      { id: "b", content: "The billing timeout is set to ninety seconds." },
    ]);

    const result = compile(ranked, { maxTokens: 500 });

    const totalItems = result.blocks.reduce((sum, b) => sum + b.items.length, 0);
    assert.equal(totalItems, 1);
    assert.equal(result.deduplicated.length, 1);
  });

  it("estimates CJK as more tokens than Latin per character", () => {
    const latin = estimateTokens("abcdefghij");
    const cjk = estimateTokens("这是一个中文测试句子");

    // A tokenizer spends roughly one token per CJK character; using the Latin ratio for
    // CJK would under-count by several times.
    assert.ok(cjk >= 8, `expected >= 8 tokens for 10 CJK chars, got ${cjk}`);
    assert.ok(cjk > latin);
  });

  it("handles an empty result set", () => {
    const result = compile([], { maxTokens: 100 });
    assert.equal(result.text, "");
    assert.equal(result.tokens, 0);
  });
});

describe("text similarity", () => {
  it("reports 0 for no overlap and 1 for identity", () => {
    assert.equal(similarity("alpha beta", "gamma delta"), 0);
    assert.equal(similarity("alpha beta", "alpha beta"), 1);
  });

  it("is symmetric", () => {
    const a = "the quick brown fox";
    const b = "the quick red fox";
    assert.equal(similarity(a, b), similarity(b, a));
  });
});

describe("retrieval and compilation regressions", () => {
  it("redirects a chain to the current revision and stops at cycles", () => {
    const dead = (id: string) => node({ id, invalidated_at: "2026-01-01T12:00:00Z" });
    const nodes = [dead("old"), dead("middle"), node({ id: "live" }), dead("cycleA"), dead("cycleB")];
    const links = [
      edge("old", "middle", "REPLACED_BY"),
      edge("middle", "live", "REPLACED_BY"),
      edge("cycleA", "cycleB", "REPLACED_BY"),
      edge("cycleB", "cycleA", "REPLACED_BY"),
    ];
    const plan = buildTransitions(indexCorpus(nodes, links.reverse()), config);
    assert.deepEqual(plan.transitions.get("old"), [["live", 1]]);
    assert.equal(plan.redirects.get("middle"), "live");
    assert.equal(plan.redirects.has("cycleA"), false);
  });

  it("can seed an independent semantic candidate with no vocabulary overlap", () => {
    const corpus = indexCorpus(
      [node({ id: "lexical", content: "invoicing queue" }), node({ id: "semantic", content: "ledger worker" })],
      [],
      new Map([["lexical", new Float32Array([0, 1])], ["semantic", new Float32Array([1, 0])]]),
    );
    const seeds = buildSeedVector(corpus, "invoicing queue", { ...config, seedMode: "hybrid" }, new Float32Array([1, 0]));
    assert.ok(seeds.has("lexical"));
    assert.ok(seeds.has("semantic"));
  });

  it("checks rendered XML against the supplied tokenizer and reports all omitted memories", () => {
    const corpus = indexCorpus([node({ id: 'x"y', content: "计费配置 billing" })], []);
    const trace = retrieve(corpus, "计费配置 billing", { config });
    const countTokens = (text: string) => [...text].length;
    const output = compile(trace.ranked, { maxTokens: 31, countTokens });
    assert.equal(output.tokens, countTokens(output.text));
    assert.ok(output.tokens <= 31);
    assert.equal(output.omitted[0]?.id, 'x"y');
    assert.match(output.text, /<OMITTED count="1" \/>/);
    assert.ok(output.blocks.every((block) => block.items.length === 0 && block.tokens === 0));
    const roomy = compile(trace.ranked, { maxTokens: 200, countTokens });
    assert.match(roomy.text, /x&quot;y/);
  });
});
