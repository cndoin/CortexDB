/**
 * Tests for the benchmark corpus itself.
 *
 * A benchmark whose corpus is wrong produces numbers that look like an algorithm result and
 * are not one. Two such bugs already happened here. These tests exist so a third cannot
 * ship quietly: they assert the properties the grader depends on, and they assert that the
 * validator actually catches violations rather than always returning an empty list.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  generateCorpus,
  queryCounts,
  validateCorpus,
  recallAtK,
  ndcgAtK,
  staleLeakage,
  staleShareOfWindow,
  SEED,
  type GeneratedCorpus,
} from "../src/benchmark/corpus.js";
import { mrrAtK } from "../src/benchmark/run-benchmark.js";

/** The corpus is expensive to generate; build it once. */
let corpus: GeneratedCorpus;

function getCorpus(): GeneratedCorpus {
  if (!corpus) corpus = generateCorpus({ noiseRecords: 0 });
  return corpus;
}

describe("corpus size", () => {
  it("produces exactly 460 queries in the required proportions", () => {
    const counts = queryCounts(getCorpus());

    // The whole point of this round: sample sizes large enough to mean something.
    assert.equal(counts.update, 100, "update queries");
    assert.equal(counts.multihop, 200, "multihop queries");
    assert.equal(counts.guardrail, 60, "guardrail queries");
    assert.equal(counts.migration, 100, "migration queries");
    assert.equal(
      counts.update + counts.multihop + counts.guardrail + counts.migration,
      460,
      "total queries"
    );
  });

  it("splits migration into 50 old-vocab and 50 control queries", () => {
    const migration = getCorpus().queries.filter((query) => query.kind === "migration");
    const old = migration.filter((query) => query.subkind === "old-vocab");
    const control = migration.filter((query) => query.subkind === "new-vocab");

    assert.equal(old.length, 50);
    assert.equal(control.length, 50);
  });

  it("is deterministic across two generations", () => {
    const first = generateCorpus({ noiseRecords: 50 });
    const second = generateCorpus({ noiseRecords: 50 });

    assert.equal(first.facts.length, second.facts.length);
    assert.deepEqual(
      first.facts.map((fact) => fact.content),
      second.facts.map((fact) => fact.content),
      "the corpus must be byte-identical under the same seed"
    );
    assert.deepEqual(
      first.queries.map((query) => query.text),
      second.queries.map((query) => query.text)
    );
  });

  it("has a fixed documented seed", () => {
    assert.equal(SEED, 0x5eed1234);
  });
});

describe("corpus invariants", () => {
  it("passes its own validator", () => {
    // If this fails, generateCorpus throws before we get here -- but asserting it explicitly
    // documents that the corpus is expected to be valid, not merely produced.
    assert.deepEqual(validateCorpus(getCorpus()), []);
  });

  it("gives every query exactly one graded answer (except guardrail phrasings)", () => {
    for (const query of getCorpus().queries) {
      if (query.kind === "guardrail") continue;
      assert.equal(
        query.relevant.length,
        1,
        `${query.kind} query has ${query.relevant.length} answers: "${query.text}"`
      );
    }
  });

  it("makes every multihop answer lexically unreachable from its question", () => {
    const stop = new Set([
      "the", "a", "an", "is", "are", "was", "were", "to", "of", "for", "and", "or", "in",
      "on", "at", "by", "it", "this", "that", "with", "we", "do", "did", "how", "what",
    ]);
    const tokens = (text: string) =>
      new Set(
        text
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(" ")
          .filter((token) => token.length > 1 && !stop.has(token))
      );

    let checked = 0;
    for (const query of getCorpus().queries) {
      if (query.kind !== "multihop") continue;
      checked++;

      const queryTokens = tokens(query.text);
      for (const index of query.relevant) {
        const answerTokens = tokens(getCorpus().facts[index].content);
        const shared = [...queryTokens].filter((token) => answerTokens.has(token));
        assert.deepEqual(
          shared,
          [],
          `multihop answer shares [${shared.join(", ")}] with "${query.text}"`
        );
      }
    }

    assert.equal(checked, 200, "expected 200 multihop queries to check");
  });

  it("makes every old-vocab migration question lexically unreachable from the live fact", () => {
    const stop = new Set([
      "the", "a", "an", "is", "are", "was", "were", "to", "of", "for", "and", "or", "in",
      "on", "at", "by", "it", "this", "that", "with", "we", "do", "did", "how", "what",
    ]);
    const tokens = (text: string) =>
      new Set(
        text
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(" ")
          .filter((token) => token.length > 1 && !stop.has(token))
      );

    let checked = 0;
    for (const query of getCorpus().queries) {
      if (query.kind !== "migration" || query.subkind !== "old-vocab") continue;
      checked++;

      const queryTokens = tokens(query.text);
      const liveTokens = tokens(getCorpus().facts[query.relevant[0]].content);
      const shared = [...queryTokens].filter((token) => liveTokens.has(token));

      assert.deepEqual(
        shared,
        [],
        `old-vocab question is lexically answerable via [${shared.join(", ")}]: "${query.text}"`
      );

      // And it MUST reach the dead fact, or the redirect has no source to redirect from.
      const staleTokens = tokens(getCorpus().facts[query.stale[0]].content);
      const reachesDead = [...queryTokens].some((token) => staleTokens.has(token));
      assert.ok(
        reachesDead,
        `old-vocab question never touches the dead fact: "${query.text}"`
      );
    }

    assert.equal(checked, 50, "expected 50 old-vocab migration queries");
  });

  it("keeps the new-vocab control case lexically answerable", () => {
    // This is the contrast that makes the old-vocab result meaningful: the control case IS
    // findable by plain text matching, so failing old-vocab isolates the redirect.
    const stop = new Set([
      "the", "a", "an", "is", "are", "was", "were", "to", "of", "for", "and", "or", "in",
      "on", "at", "by", "it", "this", "that", "with", "we", "do", "did", "how", "what",
      "used", "use",
    ]);
    const tokens = (text: string) =>
      new Set(
        text
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(" ")
          .filter((token) => token.length > 1 && !stop.has(token))
      );

    let checked = 0;
    for (const query of getCorpus().queries) {
      if (query.kind !== "migration" || query.subkind !== "new-vocab") continue;
      checked++;

      const queryTokens = tokens(query.text);
      const liveTokens = tokens(getCorpus().facts[query.relevant[0]].content);
      const shared = [...queryTokens].filter((token) => liveTokens.has(token));

      assert.ok(shared.length > 0, `new-vocab control is not lexically reachable: "${query.text}"`);
    }

    assert.equal(checked, 50);
  });

  it("gives every update chain a unique subject", () => {
    const subjects = new Set<string>();
    for (const query of getCorpus().queries) {
      if (query.kind !== "update") continue;
      const subject = query.text.replace(/^What is the /, "").replace(/ set to\?$/, "");
      assert.equal(subjects.has(subject), false, `duplicate update subject: ${subject}`);
      subjects.add(subject);
    }
    assert.equal(subjects.size, 100);
  });

  it("makes every guardrail question reach a distinct rule by intent", () => {
    const rules = getCorpus().queries.filter((query) => query.kind === "guardrail");
    const answers = new Set(rules.map((query) => query.relevant[0]));

    // 60 questions over 20 rules: three phrasings each, all pointing at the same rule.
    assert.equal(answers.size, 20, "expected 20 distinct guardrail rules");
    assert.equal(rules.length, 60);
  });

  it("buries every guardrail under more than 100 later noise turns", () => {    // The spec says the rules are queried "after 100+ distractor turns". That is a property
    // of the TIMELINE, not of the source order, and the previous corpus violated it while
    // looking correct: the rules were emitted first, so nothing followed them and the decay
    // term never had to work.
    const noisy = generateCorpus({ noiseRecords: 5000 });

    const ruleTimes = noisy.facts.filter((fact) => fact.is_guardrail).map((fact) => fact.at);
    assert.ok(ruleTimes.length > 0, "expected guardrail facts");

    const lastRuleAt = Math.max(...ruleTimes);
    const turnsAfter = noisy.facts.filter(
      (fact) => !fact.is_guardrail && fact.at > lastRuleAt
    );
    const distractorsAfter = turnsAfter.filter((fact) => fact.topic.startsWith("noise-"));

    assert.ok(
      turnsAfter.length >= 100,
      `only ${turnsAfter.length} turns follow the last guardrail`
    );
    assert.ok(
      distractorsAfter.length >= 100,
      `only ${distractorsAfter.length} distractors follow the last guardrail`
    );

    // And the whole corpus must still validate with the burial in place.
    assert.deepEqual(validateCorpus(noisy), []);
  });

  it("does not reuse a real chain's qualifier+parameter for a distractor", () => {
    const noisy = generateCorpus({ noiseRecords: 200 });

    const chainSubjects = new Set(
      noisy.queries
        .filter((query) => query.kind === "update")
        .map((query) => query.text.replace(/^What is the /, "").replace(/ set to\?$/, ""))
    );

    // No distractor may be worded so that it looks like an answer to an update query.
    for (const fact of noisy.facts) {
      if (!fact.topic.startsWith("noise-")) continue;
      // A distractor that names a real chain's subject would create a second plausible
      // answer. The generator routes those through "its own internal ..." instead.
      if (fact.content.includes("its own internal")) continue;

      for (const subject of chainSubjects) {
        const [qualifier, ...rest] = subject.split(" ");
        const param = rest.join(" ");
        if (fact.content.includes(`for ${qualifier} ${param}`)) {
          assert.fail(`distractor duplicates a chain subject: "${fact.content}"`);
        }
      }
    }
  });
});

describe("corpus validator catches real violations", () => {
  it("diagnoses malformed relevant, stale and edge indexes without throwing", () => {
    const corpus = generateCorpus({ noiseRecords: 0 });
    const query = corpus.queries.find((q) => q.kind === "multihop")!;
    query.relevant = [-1, 1.5, corpus.facts.length];
    query.stale = [-2];
    corpus.links[0].to = corpus.facts.length;
    const issues = validateCorpus(corpus);
    assert.ok(issues.some((issue) => issue.includes("out-of-range relevant")));
    assert.ok(issues.some((issue) => issue.includes("out-of-range stale")));
    assert.ok(issues.some((issue) => issue.includes("link references out-of-range")));
  });

  it("rejects contradictory and duplicate grading labels", () => {
    const corpus = generateCorpus({ noiseRecords: 0 });
    const query = corpus.queries.find((q) => q.kind === "guardrail")!;
    query.stale = [query.relevant[0], query.relevant[0]];
    const issues = validateCorpus(corpus);
    assert.ok(issues.some((issue) => issue.includes("duplicate stale")));
    assert.ok(issues.some((issue) => issue.includes("overlapping relevant and stale")));
  });

  it("rejects an old-vocabulary migration without its stale evidence label", () => {
    const corpus = generateCorpus({ noiseRecords: 0 });
    const query = corpus.queries.find((q) => q.kind === "migration" && q.subkind === "old-vocab")!;
    query.stale = [];
    assert.ok(validateCorpus(corpus).some((issue) => issue.includes("no stale evidence label")));
  });

  it("rejects missing deep-migration coverage", () => {
    const corpus = generateCorpus({ noiseRecords: 0 });
    corpus.queries = corpus.queries.filter((q) => q.kind !== "deep-migration");
    assert.ok(validateCorpus(corpus).some((issue) => issue.includes('query kind "deep-migration"')));
  });

  it("rejects a multihop answer that leaks a query term", () => {
    const broken = generateCorpus({ noiseRecords: 0 });

    const multihop = broken.queries.find((query) => query.kind === "multihop")!;
    // Rewrite the answer to contain a word from the question.
    broken.facts[multihop.relevant[0]].content = "How did we fix the checkout latency?";

    const issues = validateCorpus(broken);
    assert.ok(
      issues.some((issue) => issue.includes("multihop answer leaks query terms")),
      `validator missed a lexical leak: ${issues.join("; ")}`
    );
  });

  it("rejects a query with more than one answer", () => {
    const broken = generateCorpus({ noiseRecords: 0 });
    const query = broken.queries.find((entry) => entry.kind === "update")!;
    query.relevant = [query.relevant[0], query.relevant[0] + 1];

    const issues = validateCorpus(broken);
    assert.ok(
      issues.some((issue) => issue.includes("relevant facts, expected 1")),
      `validator missed a multi-answer query: ${issues.join("; ")}`
    );
  });

  it("rejects two graded facts with identical content", () => {
    const broken = generateCorpus({ noiseRecords: 0 });
    const query = broken.queries.find((entry) => entry.kind === "update")!;
    const other = broken.queries.filter((entry) => entry.kind === "update")[1];

    broken.facts[other.relevant[0]].content = broken.facts[query.relevant[0]].content;

    const issues = validateCorpus(broken);
    assert.ok(
      issues.some((issue) => issue.includes("identical content")),
      `validator missed duplicate content: ${issues.join("; ")}`
    );
  });

  it("rejects a query set below the minimum sample size", () => {
    const broken = generateCorpus({ noiseRecords: 0 });
    // Keep only the first 10 multihop queries: the sample-size floor must trip.
    broken.queries = broken.queries.filter(
      (query, index) => query.kind !== "multihop" || index < 100
    );

    const issues = validateCorpus(broken);
    assert.ok(
      issues.some((issue) => issue.includes('query kind "multihop"')),
      `validator missed a too-small sample: ${issues.join("; ")}`
    );
  });
});

describe("grading functions", () => {
  it("recall@k is 1 when the answer is in the window and 0 when it is not", () => {
    assert.equal(recallAtK(["a", "b", "c"], ["a"], 3), 1);
    assert.equal(recallAtK(["a", "b", "c"], ["z"], 3), 0);
    assert.equal(recallAtK(["a", "b", "c", "d"], ["d"], 3), 0);
    assert.equal(recallAtK(["a", "b", "c", "d"], ["d"], 4), 1);
  });

  it("recall@5 and recall@10 differ for an answer at rank 8", () => {
    // This is why both cutoffs are reported: a system that finds the answer late should not
    // score the same as one that finds it first.
    const hits = ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "a", "x9", "x10"];
    assert.equal(recallAtK(hits, ["a"], 5), 0);
    assert.equal(recallAtK(hits, ["a"], 10), 1);
  });

  it("ndcg@k penalises a lower position", () => {
    const first = ndcgAtK(["a", "b"], ["a"], 10);
    const second = ndcgAtK(["b", "a"], ["a"], 10);

    assert.equal(first, 1);
    assert.ok(second < first, `expected ${second} < ${first}`);
  });

  it("mrr@k is the reciprocal of the first relevant position", () => {
    assert.equal(mrrAtK(["a", "b"], ["a"], 10), 1);
    assert.equal(mrrAtK(["b", "a"], ["a"], 10), 0.5);
    assert.equal(mrrAtK(["b", "c"], ["a"], 10), 0);
  });

  it("stale leakage counts only the stale set, not every wrong answer", () => {
    assert.equal(staleLeakage(["s1", "a"], ["s1"], 10), 1);
    assert.equal(staleLeakage(["a", "b"], ["s1"], 10), 0);
  });

  it("stale share of window measures how much of the result was stale", () => {
    // Two of four returned rows are dead: this is a different question from "did any stale
    // row leak", and answers it as a proportion.
    assert.equal(staleShareOfWindow(["s1", "a", "s2", "b"], ["s1", "s2"], 4), 0.5);
    assert.equal(staleShareOfWindow([], ["s1"], 4), 0);
  });

  it("returns 0 rather than NaN for an empty relevant set", () => {
    assert.equal(recallAtK(["a"], [], 10), 0);
    assert.equal(ndcgAtK(["a"], [], 10), 0);
    assert.equal(mrrAtK(["a"], [], 10), 0);
    assert.equal(staleLeakage(["a"], [], 10), 0);
  });
});

describe("NDCG robustness", () => {
  it("does not credit repeated retrieval IDs multiple times", () => {
    assert.equal(ndcgAtK(["a", "a", "a"], ["a"], 10), 1);
    assert.equal(ndcgAtK(["a", "b"], ["a", "a"], 10), 1);
  });
});
