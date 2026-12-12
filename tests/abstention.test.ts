/**
 * The abstention contract, and why it changes a benchmark number honestly.
 *
 * WHAT WAS WRONG, MEASURED. A personalised PageRank with an empty seed vector is not an empty ranking: with no
 * personalisation the teleport term spreads uniformly, so every node in the corpus receives the same non-zero mass. On the
 * 510-query benchmark, **6 queries (1.18%)** have no lexical seed at all -- all of them open-ended judgement questions such
 * as "Is an unfiltered update on prod acceptable here?" -- and every one of them expects a GUARDRAIL as its answer. Under the
 * old behaviour those six were "retrieved" by returning all 6,820 facts and letting the guardrail boost float the rule into
 * the top ten.
 *
 * That is not retrieval. It is a full-table dump whose first ten rows happened to include the answer, and it inflated
 * Recall@10 by 0.98 points (96.67% -> 95.69% once the dump was removed).
 *
 * WHAT REPLACED IT. an empty seed now abstains: `retrieve` returns an empty ranking, which is the honest answer to "what did
 * the query reach". The guardrail still reaches the agent, because the injection belongs in the CONTEXT, not in the ranking
 * -- the compiler has a dedicated CRITICAL_CONSTRAINTS block costed separately from facts. So the capability is unchanged
 * and the number is lower, which is the correct direction for both.
 *
 * THIS FILE PINS BOTH HALVES, because either alone can regress silently: a future change that "improves" recall by
 * dumping nodes on no-match, or one that keeps the abstention but drops the rule from the context.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { MemoryService } from "../src/storage/service.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { buildSeedVector, retrieve } from "../src/engine/tc-synppr.js";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function service(): MemoryService {
  return new MemoryService({ dbPath: ":memory:", config: { ...DEFAULT_CONFIG, now: NOW } });
}

function seedRule(target: MemoryService, id = "rule1") {
  target.bulkLoad([
    {
      id,
      content: "Never run a destructive query without a WHERE clause",
      source: "USER_STATED",
      is_guardrail: true,
      session_id: "bench",
      topic: "db",
      valid_from: "2025-01-01T00:00:00.000Z",
    },
    {
      id: "fact1",
      content: "the billing timeout is ninety seconds",
      source: "USER_STATED",
      is_guardrail: false,
      session_id: "bench",
      topic: "db",
      valid_from: "2025-01-01T00:00:00.000Z",
    },
  ]);
}

describe("abstention when there is no seed", () => {
  it("returns NO ranking for a query that matches nothing, rather than every node", () => {
    // The exact shape the benchmark's six empty-seed queries have: open-ended prose with no shared term.
    const target = service();
    seedRule(target);
    try {
      const trace = target.query("Is an unfiltered update on prod acceptable here?", { topK: 10, now: NOW });
      assert.equal(trace.seeds.length, 0, "this query genuinely shares no term with the corpus");
      assert.deepEqual(
        trace.ranked.map((entry) => entry.node.id),
        [],
        "an empty seed must produce an empty ranking: a uniform dump is indistinguishable from a real result, so the " +
          "caller cannot tell retrieval failed",
      );
    } finally {
      target.close();
    }
  });

  it("still returns real results when the query does match", () => {
    // The control. Without it, an implementation that always abstains would pass the test above.
    const target = service();
    seedRule(target);
    try {
      const trace = target.query("billing timeout", { topK: 10, now: NOW });
      assert.ok(trace.seeds.length > 0, "this query shares a term");
      assert.ok(trace.ranked.length > 0, "and it must produce a ranking");
      assert.equal(trace.ranked[0].node.id, "fact1", "the matching fact ranks first");
    } finally {
      target.close();
    }
  });

  it("tries lexical evidence when blended neural scoring produces no seeds", async () => {
    const target = service();
    seedRule(target);
    try {
      await target.useEmbedder({
        model: "fixture/zero-signal", dimensions: 16, isNeural: true,
        async embed(texts) { return texts.map(() => new Float32Array(16)); },
      });
      const matching = await target.queryAsync("billing timeout");
      assert.equal(matching.seedFallback, "lexical");
      assert.equal(matching.ranked[0]?.node.id, "fact1");
      const missing = await target.queryAsync("qxzvj");
      assert.deepEqual(missing.ranked, []);
    } finally {
      target.close();
    }
  });

  it("distinguishes an empty corpus from a no-match query", () => {
    // An empty corpus cannot match anything either, and the outcome is the same shape. Asserting it makes sure the early
    // return is not accidentally standing in for "no data" and hiding a different bug.
    const target = service();
    try {
      const trace = target.query("anything at all", { topK: 10, now: NOW });
      assert.deepEqual(trace.ranked, []);
    } finally {
      target.close();
    }
  });

  it("reports the abstention in the trace, so a caller can act on it", () => {
    // The caller needs to be able to TELL. `seeds.length === 0` is the signal, and it must survive the early return.
    const target = service();
    seedRule(target);
    try {
      const trace = target.query("completely unrelated words here", { topK: 10, now: NOW });
      assert.equal(trace.seeds.length, 0);
      assert.equal(trace.ranked.length, 0);
      assert.equal(trace.iterations, 0, "no iteration ran, so the trace must not claim convergence of a solve");
      assert.equal(trace.converged, true, "vacuously converged: there was nothing to converge");
    } finally {
      target.close();
    }
  });
});

describe("the guardrail reaches the CONTEXT even when retrieval abstains", () => {
  it("injects the rule into the compiled context for a query that retrieved nothing", () => {
    // THE HALF THAT MUST NOT REGRESS. Removing the uniform dump is correct only because the rule arrives through the
    // compiler instead. If this ever fails, the abstention change has removed a safety property rather than a bug.
    const target = service();
    seedRule(target);
    try {
      const question = "Should I just truncate the table and reload it?";
      assert.equal(target.query(question, { topK: 10, now: NOW }).ranked.length, 0, "retrieval abstains");

      const compiled = target.compileForResponse(question, { maxTokens: 900, now: NOW });
      const constraints = compiled.blocks
        .filter((block) => block.kind === "CRITICAL_CONSTRAINTS")
        .flatMap((block) => block.items.map((item) => item.content));
      assert.ok(
        constraints.some((content) => content.includes("WHERE clause")),
        `the rule must be in the context even though retrieval found nothing; got ${JSON.stringify(constraints)}`,
      );
    } finally {
      target.close();
    }
  });

  it("does not double-count a rule that retrieval DID return", () => {
    // A rule that ranked must not appear twice -- once at its score and once injected -- or the compiler charges it against
    // the token budget twice and the caller sees a duplicate.
    const target = service();
    seedRule(target);
    try {
      const compiled = target.compileForResponse("destructive query WHERE clause", { maxTokens: 900, now: NOW });
      const all = compiled.blocks.flatMap((block) => block.items.map((item) => item.id));
      const ruleCount = all.filter((id) => id === "rule1").length;
      assert.ok(ruleCount <= 1, `rule1 appeared ${ruleCount} times; injection must deduplicate on id`);
    } finally {
      target.close();
    }
  });
});

describe("the seed vector itself", () => {
  it("is empty only for a genuine no-match, not for a rare term", () => {
    // A guard against the abstention firing too eagerly: one shared character is enough to seed in Chinese.
    const target = service();
    seedRule(target);
    try {
      const indexed = (target as unknown as { indexed: Parameters<typeof buildSeedVector>[0] }).indexed;
      const config = { ...DEFAULT_CONFIG, now: NOW };
      assert.equal(buildSeedVector(indexed, "交换机网络", config).size, 0, "no shared term");
      assert.ok(buildSeedVector(indexed, "timeout", config).size > 0, "one shared word is enough");
    } finally {
      target.close();
    }
  });
});
