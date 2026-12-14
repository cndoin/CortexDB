/**
 * Mixed retrieval tests (module 05).
 *
 * The three claims under test are the three that a fused retriever usually gets wrong:
 *
 *   FUSION IS RANK-BASED   a path whose scores are on a different scale cannot dominate by magnitude.
 *   REWRITES ARE BOUNDED   the original query is always present, and a rewrite cannot invent a term the
 *                          corpus does not contain.
 *   NO-ANSWER IS MEASURED  a low score is indistinguishable from a mediocre match, so answerability is a
 *                          separate decision with named signals rather than a threshold on the score.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  assessAnswerability,
  corpusVocabulary,
  fuse,
  rewriteQuery,
  runPlan,
  toScoredNodes,
  type FusedCandidate,
  type PathResult,
} from "../src/engine/retrieval-mixed.js";
import { route } from "../src/engine/router.js";
import { makeNode } from "../src/engine/node.js";

function pathResult(path: string, weight: number, ids: string[]): PathResult {
  return {
    path,
    weight,
    tookMs: 1,
    candidates: ids.map((id, index) => ({ id, score: 100 - index * 10, path })),
  };
}

describe("fusion", () => {
  it("fuses by rank, so a path with larger raw scores cannot dominate by magnitude", () => {
    // `graph` returns scores in [0,1]; `lexical` returns BM25 in the hundreds. RRF must not care.
    const graph: PathResult = {
      path: "graph",
      weight: 1,
      tookMs: 1,
      candidates: [{ id: "a", score: 0.9, path: "graph" }, { id: "b", score: 0.8, path: "graph" }],
    };
    const lexical: PathResult = {
      path: "lexical",
      weight: 1,
      tookMs: 1,
      candidates: [{ id: "c", score: 200, path: "lexical" }, { id: "d", score: 150, path: "lexical" }],
    };

    const fused = fuse([graph, lexical]);
    // The four are ranked strictly by the rank each path gave them, so all four occupy distinct positions and
    // the first of each list is above the second of each list.
    const order = fused.map((entry) => entry.id);
    assert.ok(order.indexOf("a") < order.indexOf("b"));
    assert.ok(order.indexOf("c") < order.indexOf("d"));
  });

  it("lets a weight shift the balance between paths", () => {
    // WEIGHT IS A PRIOR ON THE PATH, NOT A MULTIPLIER THAT CAN OVERWHELM RANK.
    //
    // Measured: weight 2 against 0.5 gives "a" 0.0328, "b" 0.0323, "c" 0.0082, "d" 0.0081. So rank 1 of the
    // heavy path beats rank 2 of the same path beats rank 1 of the light path -- the weight reorders AT THE
    // MARGIN, it does not let a light path's top result leapfrog a heavy path's second. That is RRF doing its
    // job: `weight / (k + rank)` with k = 60 compresses every path into a narrow band precisely so no single
    // ranker's scale can dominate.
    //
    // The first version of this test asserted the opposite ("c" above "b") and was therefore asserting a
    // property RRF does not have. The honest assertion is the one that holds: the heavy path's own ordering is
    // preserved and it occupies the top of the fusion.
    const fused = fuse([pathResult("graph", 2, ["a", "b"]), pathResult("lexical", 0.5, ["c", "d"])]);
    const order = fused.map((entry) => entry.id);
    assert.deepEqual(order, ["a", "b", "c", "d"]);
  });

  it("shows that a weight alone cannot invert rank across paths", () => {
    // A fact worth knowing when tuning: to make the light path's rank 1 beat the heavy path's rank 2 you need a
    // weight ratio of roughly (k+2)/(k+1) = 62/61, i.e. the light path must be the HEAVIER one. Weight is not a
    // substitute for a path that returns better candidates.
    const fused = fuse([pathResult("graph", 1, ["a", "b"]), pathResult("lexical", 1, ["c", "d"])]);
    assert.deepEqual(fused.map((entry) => entry.id), ["a", "c", "b", "d"]);
  });

  it("adds contributions when a candidate is found by several paths", () => {
    const fused = fuse([
      pathResult("graph", 1, ["a", "b"]),
      pathResult("lexical", 1, ["a", "c"]),
    ]);
    const a = fused.find((entry) => entry.id === "a")!;
    assert.equal(a.contributions.length, 2);
    assert.ok(a.score > fused.find((entry) => entry.id === "b")!.score);
  });

  it("keeps a protected graph candidate through the fused cutoff", () => {
    const paths = [
      pathResult("graph", 1, ["symptom", "cause"]),
      pathResult("lexical", 1, ["symptom", "related"]),
      pathResult("vector", 1, ["related", "symptom"]),
    ];
    assert.deepEqual(fuse(paths, { limit: 2 }).map(({ id }) => id), ["symptom", "related"]);
    assert.deepEqual(fuse(paths, { limit: 2, protectedOrder: ["symptom", "cause"] })
      .map(({ id }) => id), ["symptom", "cause"]);
    assert.deepEqual(fuse(paths, { limit: 2, protectedOrder: ["cause", "symptom"] })
      .map(({ id }) => id), ["cause", "symptom"]);
  });

  it("records which path produced each contribution", () => {
    const fused = fuse([pathResult("graph", 1, ["a"])]);
    assert.deepEqual(fused[0].contributions.map((entry) => entry.path), ["graph"]);
  });

  it("breaks a tie by id, so the order never depends on insertion", () => {
    const forward = fuse([pathResult("p", 1, ["b", "a"])]);
    const reverse = fuse([pathResult("p", 1, ["b", "a"])]);
    assert.deepEqual(forward.map((entry) => entry.id), reverse.map((entry) => entry.id));
  });

  it("honours the limit", () => {
    const fused = fuse([pathResult("p", 1, ["a", "b", "c", "d"])], { limit: 2 });
    assert.equal(fused.length, 2);
  });
});

describe("query rewriting", () => {
  const vocabulary = new Set([
    "timeout", "timeouts", "deploy", "deployed", "deployment", "billing", "ledger",
    "cache", "invalidated", "invalidate",
  ]);

  it("always includes the original query first", () => {
    const variants = rewriteQuery("what is the billing timeout", vocabulary);
    assert.equal(variants[0].kind, "original");
    assert.equal(variants[0].text, "what is the billing timeout");
  });

  it("adds a stemmed variant when the corpus has the stem", () => {
    const variants = rewriteQuery("deployed billing timeout", vocabulary);
    assert.ok(variants.some((variant) => variant.kind === "stemmed"));
  });

  it("does not invent a term the corpus does not contain", () => {
    // The bound that matters: a rewrite built from corpus vocabulary CANNOT introduce a word that is not
    // already in the query or in the corpus, so it can never widen a search into a hallucination.
    //
    // Measured on a query whose terms are all absent from the vocabulary: the result is the original query and
    // nothing else. That is the correct behaviour and it is also the limit -- a deterministic rewriter cannot
    // bridge a genuine paraphrase, which is why `answerability` reports the gap instead of hiding it.
    const variants = rewriteQuery("kubeflow operator reconciliation", vocabulary);
    assert.deepEqual(variants, [{ text: "kubeflow operator reconciliation", kind: "original" }]);
  });

  it("adds only corpus terms, never a synonym from outside it", () => {
    const variants = rewriteQuery("deployed billing", vocabulary);
    const corpusWords = new Set([...vocabulary].map((term) => term.toLowerCase()));
    for (const variant of variants) {
      for (const token of variant.text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
        assert.ok(
          corpusWords.has(token) || ["deployed", "billing", "what", "is", "the"].includes(token),
          `variant "${variant.text}" introduced "${token}"`,
        );
      }
    }
  });

  it("is deterministic", () => {
    const first = rewriteQuery("deployed billing timeout", vocabulary);
    const second = rewriteQuery("deployed billing timeout", vocabulary);
    assert.deepEqual(first, second);
  });

  it("respects the variant cap", () => {
    const variants = rewriteQuery("billing timeout deployed cache invalidated ledger", vocabulary, {
      maxVariants: 2,
    });
    assert.equal(variants.length, 2);
  });
});

describe("answerability", () => {
  const nodes = new Map<string, ReturnType<typeof makeNode>>([
    ["a", makeNode({ id: "a", content: "the billing timeout is ninety seconds", topic: "billing" })],
    ["b", makeNode({ id: "b", content: "the billing retry limit is three", topic: "billing" })],
  ]);
  const vocabulary = corpusVocabulary(nodes.values());

  const fused = (...scores: number[]): FusedCandidate[] =>
    scores.map((score, index) => ({
      id: `c${index}`,
      score,
      contributions: [{ path: "graph", rank: index + 1, contribution: score }],
    }));

  it("calls a question answerable when terms are present and the ranking separates", () => {
    const report = assessAnswerability("billing timeout", fused(0.9, 0.4, 0.2, 0.1, 0.05), {
      nodes,
      vocabulary,
    });
    assert.equal(report.verdict, "ANSWERABLE");
    assert.deepEqual(report.missing_terms, []);
  });

  it("names the terms the corpus does not contain", () => {
    const report = assessAnswerability("kubeflow reconciliation strategy", fused(0.5, 0.4), {
      nodes,
      vocabulary,
    });
    assert.equal(report.signals.coverage.fired, true);
    assert.ok(report.missing_terms.includes("kubeflow"));
    assert.match(report.summary, /does not contain/);
    // Zero coverage is decisive on its own: there is no fragment of the corpus that discusses this, so a
    // respectable top score is a coincidence rather than an answer.
    assert.equal(report.verdict, "INSUFFICIENT");
  });

  it("does not call a partially covered query unanswerable", () => {
    // ONE MISSING TERM IS NOT DISQUALIFYING, and this is the calibration that matters: a question that adds
    // an extra word the corpus does not use ("billing timeout nonexistentword") still has a real answer. Two of
    // three distinctive terms resolve, so coverage is 0.67, above the 0.34 floor.
    //
    // The first version of this test asserted the coverage signal had fired, which was wrong: it had not.
    // Measured coverage 0.667 against a floor of 0.34.
    const partial = assessAnswerability("billing timeout nonexistentword", fused(0.9, 0.1, 0.05), {
      nodes,
      vocabulary,
    });
    assert.equal(partial.signals.coverage.fired, false);
    assert.equal(partial.verdict, "ANSWERABLE");
    assert.deepEqual(partial.missing_terms, ["nonexistentword"]);
  });

  it("fires coverage once a majority of distinctive terms are absent", () => {
    const mostlyMissing = assessAnswerability("billing kubeflow operator", fused(0.9, 0.1, 0.05), {
      nodes,
      vocabulary,
    });
    assert.equal(mostlyMissing.signals.coverage.fired, true);
    assert.equal(mostlyMissing.verdict, "WEAK");
  });

  it("reports a flat ranking as weak even when the terms are present", () => {
    // Every candidate within 1% of the top: the ranking knows nothing, and presenting its first element as an
    // answer is presenting a coin flip.
    const flat = assessAnswerability("billing timeout", fused(0.5, 0.499, 0.498, 0.497, 0.496), {
      nodes,
      vocabulary,
    });
    assert.equal(flat.signals.margin.fired, true);
    assert.notEqual(flat.verdict, "ANSWERABLE");
  });

  it("reports INSUFFICIENT when nothing was retrieved", () => {
    const report = assessAnswerability("billing timeout", [], { nodes, vocabulary });
    assert.equal(report.verdict, "INSUFFICIENT");
  });

  it("treats a query of only generic words as full coverage rather than no coverage", () => {
    // "what is the problem" has no distinctive term, and reporting 0% coverage for it would be a false
    // negative that makes every terse question look unanswerable.
    const report = assessAnswerability("what is the problem", fused(0.9, 0.1), { nodes, vocabulary });
    assert.equal(report.signals.coverage.value, 1);
  });

  it("explains itself", () => {
    const report = assessAnswerability("kubeflow reconciliation", fused(0.001, 0.0009, 0.0008), {
      nodes,
      vocabulary,
    });
    assert.ok(report.summary.length > 20);
    assert.ok(report.signals.coverage.note.length > 0);
  });
});

describe("running a plan", () => {
  it("runs every path in the plan and fuses the result", () => {
    const plan = route("why did checkout latency spike", {
      nodeCount: 1_000,
      edgeCount: 500,
      now: Date.now(),
      hasEmbedder: false,
    });

    const seen: string[] = [];
    const result = runPlan(
      "why did checkout latency spike",
      (query, limit, path) => {
        seen.push(path);
        return pathResult(path, 1, [`${path}-1`, `${path}-2`]);
      },
      { plan, limit: 5 },
    );

    assert.ok(result.paths.length > 0);
    assert.ok(seen.includes("graph"), `expected a graph path, ran ${seen.join(",")}`);
    assert.ok(result.fused.length > 0);
    assert.ok(result.rewrites[0].kind === "original");
  });

  it("survives a path that throws, and records it as empty", () => {
    const plan = route("billing timeout", {
      nodeCount: 100,
      edgeCount: 10,
      now: Date.now(),
      hasEmbedder: false,
    });

    const result = runPlan(
      "billing timeout",
      (_query, _limit, path) => {
        if (path === "lexical") throw new Error("the index is unavailable");
        return pathResult(path, 1, [`${path}-1`]);
      },
      { plan, limit: 5 },
    );

    const lexical = result.paths.find((entry) => entry.path === "lexical");
    assert.ok(lexical, "the failed path must still be represented");
    assert.equal(lexical.candidates.length, 0);
  });

  it("converts fused candidates back to scored nodes without losing provenance", () => {
    const nodes = new Map([
      ["a", makeNode({ id: "a", content: "the billing timeout is ninety seconds", topic: "billing" })],
    ]);
    const fused = fuse([pathResult("graph", 1, ["a"])]);
    const scored = toScoredNodes(fused, nodes);
    assert.equal(scored.length, 1);
    assert.equal(scored[0].via, "graph");
  });

  it("skips a fused candidate whose node no longer exists", () => {
    // A candidate can outlive its node when a write lands between retrieval and conversion. Dropping it is
    // right; inventing a placeholder is not.
    const fused = fuse([pathResult("graph", 1, ["gone"])]);
    assert.deepEqual(toScoredNodes(fused, new Map()), []);
  });
});


describe("independent retrieval evidence", () => {
  it("does not reward duplicate candidates or repeated variants of one path", () => {
    const baseline = fuse([pathResult("lexical", 1, ["a", "b"]), pathResult("vector", 1, ["b"])]);
    const repeated = fuse([pathResult("lexical", 1, ["a", "b", "a"]),
      pathResult("lexical", 1, ["a", "b"]), pathResult("vector", 1, ["b"])]);
    assert.deepEqual(repeated, baseline);
    assert.equal(repeated[0].id, "b");
  });

  it("does not confuse protected rank with additional answer evidence", () => {
    const nodes = new Map(["a", "b", "c", "d", "e"].map(id =>
      [id, makeNode({ id, content: "billing timeout" })]));
    const raw = fuse([pathResult("graph", 1, ["a", "b", "c", "d", "e"])]);
    const protectedRank = fuse([pathResult("graph", 1, ["a", "b", "c", "d", "e"])],
      { protectedOrder: ["a"] });
    const vocabulary = corpusVocabulary(nodes.values());
    assert.equal(assessAnswerability("billing timeout", raw, { nodes, vocabulary }).verdict,
      assessAnswerability("billing timeout", protectedRank, { nodes, vocabulary }).verdict);
    assert.equal(protectedRank[0].evidenceScore, raw[0].score);
    assert.ok(protectedRank[0].score > raw[0].score);
  });

  it("treats a lexical miss with semantic evidence as a lead, never a confirmed answer", () => {
    const nodes = new Map([["a", makeNode({ id: "a", content: "the car stopped" })]]);
    const vocabulary = corpusVocabulary(nodes.values());
    const semantic = fuse([pathResult("vector", 1, ["a"])]);
    assert.equal(assessAnswerability("automobile halted", semantic, { nodes, vocabulary }).verdict, "WEAK");
    const lexical = fuse([pathResult("lexical", 1, ["a"])]);
    assert.equal(assessAnswerability("automobile halted", lexical, { nodes, vocabulary }).verdict, "INSUFFICIENT");
  });
});
