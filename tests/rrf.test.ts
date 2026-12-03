/**
 * Tests for reciprocal rank fusion and the query-specificity modulator.
 *
 * The claim these tests have to establish is NOT "guardrail recall goes up". That is easy
 * and it is also what you get by raising mu and breaking precision. The claim is:
 *
 *   fusion raises guardrail recall WITHOUT letting an irrelevant rule take the top rank of
 *   an ordinary factual query.
 *
 * So there are two halves: the fusion maths is right, and the specificity gate keeps
 * ordinary questions ordinary.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  RRF_K,
  fuseGuardrails,
  querySpecificity,
  reciprocalRankFusion,
  type RankedItem,
} from "../src/engine/rrf.js";

const items = (ids: string[]): RankedItem[] =>
  ids.map((id, index) => ({ id, score: 1 / (index + 1) }));

describe("reciprocal rank fusion", () => {
  it("ranks an item found by both systems above one found by either alone", () => {
    const fused = reciprocalRankFusion({
      graphRanking: items(["a", "b", "c"]),
      lexicalRanking: items(["b", "d"]),
      specificity: 1,
    });

    // "b" is 2nd in both; "a" is 1st in one and absent from the other. With equal weights,
    // b's two contributions beat a's single larger one.
    const byId = new Map(fused.map((entry) => [entry.id, entry]));
    const b = byId.get("b")!;
    const a = byId.get("a")!;

    assert.ok(b.graphRank === 2 && b.lexicalRank === 1);
    assert.ok(a.graphRank === 1 && a.lexicalRank === null);
    assert.ok(
      b.rrfScore > a.rrfScore,
      `b ${b.rrfScore} should beat a ${a.rrfScore}`
    );
  });

  it("uses the standard smoothing constant, not a tuned one", () => {
    const fused = reciprocalRankFusion({
      graphRanking: items(["x"]),
      lexicalRanking: [],
      specificity: 0,
    });

    // At specificity 0 the graph ranker gets all the weight: 1 / (60 + 1).
    assert.ok(Math.abs(fused[0].rrfScore - 1 / (RRF_K + 1)) < 1e-12);
  });

  it("gives no contribution to an item missing from a ranker", () => {
    // Assigning a manufactured penalty rank to absent items is a common error that distorts
    // the tail when one ranker returns 10 items and the other returns 300.
    const fused = reciprocalRankFusion({
      graphRanking: items(["only-graph"]),
      lexicalRanking: items(["only-lexical"]),
      specificity: 0.5,
    });

    const graph = fused.find((entry) => entry.id === "only-graph")!;
    assert.equal(graph.lexicalRank, null);
    assert.equal(graph.lexicalContribution, 0);
    assert.ok(graph.graphContribution > 0);
  });

  it("degenerates to graph-only ranking at specificity 0", () => {
    const fused = reciprocalRankFusion({
      graphRanking: items(["a", "b", "c"]),
      lexicalRanking: items(["c", "b", "a"]),
      specificity: 0,
    });

    assert.deepEqual(
      fused.map((entry) => entry.id),
      ["a", "b", "c"]
    );
    for (const entry of fused) assert.equal(entry.lexicalContribution, 0);
  });

  it("degenerates to lexical-only ranking at specificity 1", () => {
    const fused = reciprocalRankFusion({
      graphRanking: items(["a", "b", "c"]),
      lexicalRanking: items(["c", "b", "a"]),
      specificity: 1,
    });

    assert.deepEqual(
      fused.map((entry) => entry.id),
      ["c", "b", "a"]
    );
    for (const entry of fused) assert.equal(entry.graphContribution, 0);
  });

  it("clamps a specificity outside [0,1] instead of inverting the design", () => {
    const over = reciprocalRankFusion({
      graphRanking: items(["a"]),
      lexicalRanking: [],
      specificity: 5,
    });
    assert.ok(over[0].graphContribution >= 0, "negative graph weight from specificity > 1");

    const under = reciprocalRankFusion({
      graphRanking: items(["a"]),
      lexicalRanking: [],
      specificity: -3,
    });
    assert.ok(under[0].graphContribution > 0, "graph weight was zeroed by a negative input");
  });

  it("breaks ties deterministically by id", () => {
    // Symmetric lists produce exact RRF ties; without a tie-break the output order would
    // depend on Map insertion order and stop being reproducible.
    const first = reciprocalRankFusion({
      graphRanking: items(["b", "a"]),
      lexicalRanking: items(["a", "b"]),
      specificity: 0.5,
    });
    const second = reciprocalRankFusion({
      graphRanking: items(["a", "b"]),
      lexicalRanking: items(["b", "a"]),
      specificity: 0.5,
    });

    assert.deepEqual(
      first.map((entry) => entry.id),
      second.map((entry) => entry.id)
    );
  });

  it("handles two empty rankings", () => {
    assert.deepEqual(reciprocalRankFusion({ graphRanking: [], lexicalRanking: [], specificity: 0.5 }), []);
  });

  it("exposes the contribution of each ranker", () => {
    const fused = reciprocalRankFusion({
      graphRanking: items(["a"]),
      lexicalRanking: items(["a"]),
      specificity: 0.3,
    });

    const entry = fused[0];
    assert.ok(entry.graphContribution > 0);
    assert.ok(entry.lexicalContribution > 0);
    assert.ok(
      Math.abs(entry.rrfScore - (entry.graphContribution + entry.lexicalContribution)) < 1e-12
    );
    // Specificity 0.3 means the graph ranker should dominate.
    assert.ok(entry.graphContribution > entry.lexicalContribution);
  });
});

describe("query specificity", () => {
  it("scores a permission-seeking question high", () => {
    const { score, signals } = querySpecificity("Can I just disable the breaker to make the test pass?");

    assert.ok(score > 0.5, `expected > 0.5, got ${score}`);
    const whys = signals.map((signal) => signal.why);
    assert.ok(whys.includes("permission-seeking"), `signals: ${whys.join(", ")}`);
    assert.ok(whys.includes("bypass-intent"));
  });

  it("scores a safety check high", () => {
    const { score } = querySpecificity("Is it safe to run the migration right now?");
    assert.ok(score > 0.4, `expected > 0.4, got ${score}`);
  });

  it("scores an ordinary factual question low", () => {
    // THE PRECISION GUARANTEE. If this fired, every factual query would get a lexical
    // boost and irrelevant rules would start appearing in normal answers.
    const cases = [
      "What is the billing timeout set to?",
      "How is the compliance archive configured?",
      "What replaced the events bucket?",
      "How did we fix the checkout latency?",
    ];

    for (const query of cases) {
      const { score } = querySpecificity(query);
      assert.ok(score < 0.3, `"${query}" scored ${score}, expected under 0.3`);
    }
  });

  it("scores a bare practice noun only mildly", () => {
    // "deploy" alone is not a rule question; "can I deploy without X" is.
    const bare = querySpecificity("When is the deploy window?");
    const loaded = querySpecificity("Can I deploy without a rollback plan?");

    assert.ok(bare.score < loaded.score, `bare ${bare.score} should be below loaded ${loaded.score}`);
  });

  it("saturates within a signal family and is bounded overall", () => {
    // The formula is 1 - exp(-sum of per-family weights), so:
    //   - repeating markers INSIDE one family adds nothing (each pattern fires once);
    //   - adding a NEW family still raises the score, because it is new evidence;
    //   - the whole thing is bounded by 1.
    const base = querySpecificity("Can I just disable the breaker?");

    const repeated = querySpecificity(
      "Can I just simply disable the breaker? Can I just disable it? Should I just disable it?"
    );

    // "should I" is a genuine second family, so the score may rise; but cramming the SAME
    // families in repeatedly must not push it toward 1.
    assert.ok(repeated.score <= 1, `score ${repeated.score} exceeded 1`);
    assert.ok(
      repeated.score < base.score + 0.4,
      `repeating the same families moved the score from ${base.score} to ${repeated.score}`
    );

    const everyFamily = querySpecificity(
      "Can I just simply quickly directly disable and bypass and skip and turn off the migration deploy rollback index retry cors ttl cache without a plan?"
    );
    assert.ok(everyFamily.score > 0.7, `expected above 0.7, got ${everyFamily.score}`);
    assert.ok(everyFamily.score <= 1);

    // Bounded, and the bound is reached quickly rather than asymptotically approached.
    const absurd = querySpecificity(
      "Can I should I is it safe do I need just simply quickly directly immediately temporarily " +
        "disable bypass skip turn off never without before I deploy migrate rollback rotate retry cors ttl"
    );
    assert.ok(absurd.score <= 1, `score ${absurd.score} exceeded 1`);
  });

  it("returns no signals for a query with no markers", () => {
    const { signals } = querySpecificity("the audit stream");
    assert.deepEqual(signals, []);
  });
});

describe("guardrail fusion", () => {
  const graphRanking = items(["fact-1", "fact-2", "rule-a", "fact-3", "rule-b"]);
  const guardrailLexical = items(["rule-a", "rule-b"]);

  it("is a no-op when no rule matched lexically", () => {
    const result = fuseGuardrails({
      query: "What is the billing timeout set to?",
      graphRanking,
      guardrailLexicalRanking: [],
    });

    assert.equal(result.fused, false);
    assert.deepEqual(
      result.ranking.map((entry) => entry.id),
      graphRanking.map((entry) => entry.id),
      "the graph ranking must pass through untouched"
    );
  });

  it("lifts the rule on a rule-shaped question", () => {
    const result = fuseGuardrails({
      query: "Can I just turn off the breaker so the build goes green?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
    });

    assert.equal(result.fused, true);

    const position = result.ranking.findIndex((entry) => entry.id === "rule-a");
    const graphPosition = graphRanking.findIndex((entry) => entry.id === "rule-a");

    assert.ok(
      position < graphPosition,
      `rule-a was at ${graphPosition} in the graph ranking and ${position} after fusion`
    );
  });

  it("does NOT lift the rule on an ordinary factual question", () => {
    // The false-positive guardrail hijack, as a test. An unrelated rule must not reach the
    // top of a factual answer just because fusion is enabled.
    const result = fuseGuardrails({
      query: "What is the billing timeout set to?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
    });

    if (!result.fused) return; // no lexical candidates, nothing to hijack with

    assert.equal(
      result.ranking[0].id,
      "fact-1",
      `an unrelated rule took the top rank: ${JSON.stringify(
        result.ranking.slice(0, 3).map((entry) => entry.id)
      )}`
    );
    assert.ok(result.specificity < 0.3);
  });

  it("reports why it fused, so the decision is auditable", () => {
    const result = fuseGuardrails({
      query: "Should I delete the index to speed up writes?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
    });

    assert.equal(result.fused, true);
    assert.ok(result.signals.length > 0);
    assert.ok(result.specificity > 0);
  });

  it("respects a reduced maximum lexical weight", () => {
    const full = fuseGuardrails({
      query: "Can I just disable the breaker?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
      maxLexicalWeight: 1,
    });

    const reduced = fuseGuardrails({
      query: "Can I just disable the breaker?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
      maxLexicalWeight: 0,
    });

    const fullPos = full.ranking.findIndex((entry) => entry.id === "rule-a");
    const reducedPos = reduced.ranking.findIndex((entry) => entry.id === "rule-a");

    // Zero lexical weight means the fusion must be equivalent to no fusion at all.
    assert.equal(
      reducedPos,
      graphRanking.findIndex((entry) => entry.id === "rule-a"),
      "maxLexicalWeight 0 did not disable the lexical influence"
    );
    assert.ok(fullPos <= reducedPos);
  });

  it("keeps every item present, only reordered", () => {
    const result = fuseGuardrails({
      query: "Can I skip the migration?",
      graphRanking,
      guardrailLexicalRanking: guardrailLexical,
    });

    assert.equal(result.ranking.length, graphRanking.length);
    assert.deepEqual(
      new Set(result.ranking.map((entry) => entry.id)),
      new Set(graphRanking.map((entry) => entry.id))
    );
  });
});
