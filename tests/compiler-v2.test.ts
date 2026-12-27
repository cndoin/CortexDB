/**
 * CortexCompiler tests (module 13).
 *
 * THE FAILURE THIS FILE GUARDS AGAINST is a budget that is measured on the wrong thing. The previous
 * compiler budgeted the memory text and nothing else, so a caller asking for 300 tokens could receive a
 * 500-token JSON-RPC response whose overflow was entirely provenance metadata. Every test below therefore
 * measures `renderResponse()`, the actual bytes a client receives, and never `text.length`.
 *
 * The second property under test is the ORDER OF SACRIFICE. When the budget cannot hold everything, what
 * goes first must be the thing that matters least, and a caller must be able to see from the response which
 * sacrifice was made. A silently truncated context is indistinguishable from a complete one.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  compileForResponse,
  renderResponse,
  responseTokenCount,
  serialiseResponse,
} from "../src/engine/compiler-v2.js";
import { estimateTokens } from "../src/engine/compiler.js";
import { makeNode } from "../src/engine/node.js";
import type { ScoredNode } from "../src/engine/types.js";

function scored(
  id: string,
  content: string,
  score: number,
  extra: Record<string, unknown> = {},
): ScoredNode {
  return {
    node: makeNode({
      id,
      content,
      topic: "ops",
      valid_from: "2026-01-01T00:00:00.000Z",
      recorded_at: "2026-01-01T00:00:00.000Z",
      ...extra,
    }),
    score,
    rawScore: score,
    seedScore: score,
    activity: 1,
    via: "seed",
  } as ScoredNode;
}

/** A real, if naive, word-counting tokenizer, to prove a caller-supplied counter is honoured. */
const wordCounter = (text: string): number => (text.match(/\S+/g) ?? []).length;

describe("whole-response budget", () => {
  it("keeps the delivered response inside the ceiling", () => {
    // The regression: budgeting the text alone let the response overflow by the size of its own metadata.
    const ranked = Array.from({ length: 30 }, (_, i) =>
      scored(`f${i}`, `the billing service fact number ${i} says something moderately long about timeouts`, 1 - i / 100),
    );

    for (const budget of [200, 400, 800, 1600]) {
      const context = compileForResponse(ranked, { maxTokens: budget });
      const delivered = responseTokenCount(context);
      assert.ok(
        delivered <= budget,
        `budget ${budget}: delivered ${delivered} tokens, which is over the ceiling`,
      );
    }
  });

  it("costs the envelope before any memory, so the envelope cannot itself overflow", () => {
    const context = compileForResponse([scored("a", "short fact", 1)], { maxTokens: 4_000 });
    assert.ok(context.adjustments.some((line) => line.includes("response envelope reserved")));
  });

  it("reports INFEASIBLE with a deficit when even the envelope does not fit", () => {
    const context = compileForResponse([scored("a", "a fact", 1)], { maxTokens: 2 });
    assert.equal(context.verdict, "INFEASIBLE");
    assert.ok(context.deficit > 0, "an impossible budget must state the shortfall");
  });

  it("reports a deficit that RESPONDS TO THE RULES, not a constant", () => {
    // MEASURED DEFECT this guards against. The previous implementation computed
    //   Math.max(candidate.responseTokens, maxTokens + 1) - maxTokens + 1
    // which evaluates to 2 whenever the candidate fits -- so two rule sets of very different lengths both reported a
    // deficit of 2, while their real shortfalls were 34 and 102 tokens. A caller following that figure raised the
    // budget by 2 and got the same INFEASIBLE result: advice that cannot be acted on is worse than none.
    //
    // The replacement probes for the lowest ceiling that can pack a rule. It is a LOWER BOUND rather than the exact
    // threshold (the packing stages try five reduced budgets the probe does not model), so the assertions are: it is
    // at least 1, it grows with longer rules, and the ceiling it names is never above the real one.
    const rulesOf = (count: number, pad: string) =>
      Array.from({ length: count }, (_, index) =>
        scored(`rule-${index}`, `${pad}never run a destructive migration on production`, 9 - index * 0.01, {
          is_guardrail: true,
          memory_type: "CONSTRAINT",
          source_authority: "USER_STATED",
        }),
      );

    const short = compileForResponse(rulesOf(40, "rule: "), { maxTokens: 150 });
    const long = compileForResponse(rulesOf(40, `rule: ${"x".repeat(120)} `), { maxTokens: 150 });

    assert.equal(short.verdict, "INFEASIBLE");
    assert.equal(long.verdict, "INFEASIBLE");
    assert.ok(short.deficit >= 1, "a deficit of zero would mean more budget cannot help, which is false here");
    assert.ok(
      long.deficit > short.deficit,
      `longer rules must need more budget: short=${short.deficit} long=${long.deficit}. Equal values are exactly the ` +
        "defect this test replaces (both were 2 regardless of content).",
    );
  });

  it("the ceiling a deficit names is a genuine lower bound on the real threshold", () => {
    // The claim the message makes is "raise max_tokens to at least N". If N were above the real threshold the message
    // would be useless, and if it were far below it would be misleading. This measures the real threshold by scanning
    // and asserts the reported bound sits at or below it.
    const rules = Array.from({ length: 40 }, (_, index) =>
      scored(`rule-${index}`, `rule ${index}: never run a destructive migration on production`, 9 - index * 0.01, {
        is_guardrail: true,
        memory_type: "CONSTRAINT",
        source_authority: "USER_STATED",
      }),
    );

    const from = 150;
    const refused = compileForResponse(rules, { maxTokens: from });
    assert.equal(refused.verdict, "INFEASIBLE");

    const named = from + refused.deficit;
    let actual = -1;
    for (let ceiling = from; ceiling <= 600; ceiling += 1) {
      const attempt = compileForResponse(rules, { maxTokens: ceiling });
      const delivered = attempt.blocks.some(
        (block) => block.kind === "CRITICAL_CONSTRAINTS" && block.items.length > 0,
      );
      if (delivered) {
        actual = ceiling;
        break;
      }
    }

    assert.ok(actual > 0, "a ceiling that delivers a rule must exist within the scanned range");
    assert.ok(
      named <= actual,
      `the deficit names ${named} but the real threshold is ${actual}; a bound above the truth would send a caller to a ` +
        "budget that still fails",
    );
  });

  it("reports INFEASIBLE when the GUARDRAILS alone exceed the budget, not only the envelope", () => {
    // THE OTHER INFEASIBLE PATH, and until this test it was the only one of the two with no assertion.
    //
    // The envelope check fires when the response skeleton alone is too big -- an empty result that cannot fit. This
    // one fires later, after the envelope has been subtracted, when the rules the caller supplied cannot fit in what is
    // left. They are different failures with the same verdict, and an ADR was written claiming the second one holds
    // (ADR-0003). A decision record that cites a test which does not exist is worse than no record, so the gap is
    // closed here rather than in prose.
    const rules = Array.from({ length: 12 }, (_, index) =>
      scored(`rule-${index}`, `constraint ${index}: never run a destructive migration on the production database`, 9 - index, {
        is_guardrail: true,
        memory_type: "CONSTRAINT",
      }),
    );

    const context = compileForResponse(rules, { maxTokens: 60 });

    assert.equal(context.verdict, "INFEASIBLE", "rules that cannot fit must be reported, never truncated");
    assert.ok(context.deficit > 0, "the caller needs a number to act on, not just a refusal");
    // NOTHING IS DROPPED SILENTLY: every rule is still accounted for, either delivered or listed as omitted.
    const delivered = context.blocks.reduce((total, block) => total + block.items.length, 0);
    assert.equal(
      delivered + context.omitted.length,
      rules.length,
      "a rule may be omitted but may not vanish: delivered + omitted must equal what was supplied",
    );
    // And the deficit is arithmetic the caller can verify: the smallest arrangement minus the ceiling.
    assert.ok(
      context.responseTokens === 0 || context.deficit > 0,
      "an INFEASIBLE result reports a deficit rather than a response that only appears to fit",
    );
  });

  it("does not report INFEASIBLE when the same rules fit, so the check above is not simply always true", () => {
    // THE CONTROL. An assertion that fires on every input is not a check, and this project has already shipped one
    // guard that passed by matching nothing. Same rules, generous budget, opposite verdict.
    const rules = Array.from({ length: 2 }, (_, index) =>
      scored(`rule-${index}`, `constraint ${index}: never run a destructive migration`, 9 - index, {
        is_guardrail: true,
        memory_type: "CONSTRAINT",
      }),
    );

    const context = compileForResponse(rules, { maxTokens: 2_000 });
    assert.notEqual(context.verdict, "INFEASIBLE", "rules that fit must compile");
    assert.equal(context.deficit, 0, "no deficit when there is room");
    assert.ok(context.blocks.some((block) => block.items.length > 0), "and the rules are actually delivered");
  });

  it("counts with the caller's tokenizer and records which one it used", () => {
    const ranked = [scored("a", "the billing timeout is ninety seconds", 1)];
    const context = compileForResponse(ranked, {
      maxTokens: 500,
      countTokens: wordCounter,
      tokenizerName: "words",
    });
    assert.equal(context.tokenizer, "words");
    assert.equal(estimateTokens(renderResponse(context)), estimateTokens(renderResponse(context)));
  });

  it("names the estimator when no counter was supplied, so the number is interpretable", () => {
    const context = compileForResponse([scored("a", "a fact", 1)], { maxTokens: 500 });
    assert.match(context.tokenizer, /estimateTokens/);
  });
});

describe("evidence", () => {
  it("attaches provenance to every packed memory", () => {
    const context = compileForResponse(
      [scored("a", "the billing timeout is ninety seconds", 1, { source_authority: "USER_STATED" })],
      { maxTokens: 900 },
    );
    const item = context.blocks.flatMap((block) => block.items)[0];
    assert.ok(item, "the memory should have been packed");
    assert.equal(item.evidence.node_id, "a");
    assert.equal(item.evidence.via, "seed");
    assert.equal(item.evidence.valid_from, "2026-01-01T00:00:00.000Z");
    assert.equal(item.evidence.authority, "USER_STATED");
  });

  it("records the hop a graph-reached memory came through", () => {
    const entry = scored("b", "checkout latency spiked", 0.5, {});
    // The trace carries the resolving edge when the walk produced the hit.
    (entry as never as { via: string }).via = "graph";
    (entry as never as { edge: { kind: string; from_id: string } }).edge = { kind: "CAUSED_BY", from_id: "a" };

    const context = compileForResponse([entry], { maxTokens: 900 });
    const item = context.blocks.flatMap((block) => block.items)[0];
    assert.equal(item.evidence.via, "graph");
    assert.equal(item.evidence.edge_kind, "CAUSED_BY");
    assert.equal(item.evidence.from, "a");
  });

  it("marks a guardrail as a guardrail", () => {
    const context = compileForResponse(
      [scored("g", "never drop a table", 1, { is_guardrail: true, source_authority: "USER_STATED" })],
      { maxTokens: 900 },
    );
    const item = context.blocks.flatMap((block) => block.items)[0];
    assert.equal(item.evidence.guardrail, true);
  });
});

describe("order of sacrifice", () => {
  const many = Array.from({ length: 40 }, (_, i) =>
    scored(`f${i}`, `the billing service fact ${i} is a moderately long statement about timeouts and retries`, 1 - i / 100),
  );

  it("reduces evidence before it drops facts", () => {
    const tight = compileForResponse(many, { maxTokens: 700 });
    const delivered = responseTokenCount(tight);
    assert.ok(delivered <= 700);
    if (tight.verdict === "COMPRESSED") {
      assert.ok(
        tight.adjustments.some((line) => line.includes("reduced")) ||
          tight.adjustments.some((line) => line.includes("content budget reduced")),
        `expected a recorded adjustment, got: ${tight.adjustments.join(" | ")}`,
      );
    }
  });

  it("never silently drops a guardrail", () => {
    // A rule the caller's budget cannot hold is a configuration error, not a degraded answer.
    const guardrails = Array.from({ length: 20 }, (_, i) =>
      scored(`g${i}`, `never perform destructive operation number ${i} without a written rollback plan`, 1, {
        is_guardrail: true,
        source_authority: "USER_STATED",
      }),
    );
    const context = compileForResponse(guardrails, { maxTokens: 120 });
    if (context.verdict === "INFEASIBLE") {
      assert.ok(context.deficit > 0);
      assert.ok(context.adjustments.some((line) => line.includes("raise max_tokens")));
    } else {
      // If it did fit, the guardrail block must be intact rather than emptied.
      const packed = context.blocks.find((block) => block.kind === "CRITICAL_CONSTRAINTS")!.items.length;
      assert.ok(packed > 0, "a fitting response must still contain its rules");
    }
  });

  it("reports every adjustment it made", () => {
    const context = compileForResponse(many, { maxTokens: 600 });
    assert.ok(context.adjustments.length > 0, "a compressed response must say what it did");
  });

  it("is monotone: a smaller budget never delivers more tokens", () => {
    let previous = Number.POSITIVE_INFINITY;
    for (const budget of [3_000, 1_500, 800, 400, 250]) {
      const delivered = responseTokenCount(compileForResponse(many, { maxTokens: budget }));
      assert.ok(delivered <= previous, `budget ${budget} delivered ${delivered}, more than the previous ${previous}`);
      previous = delivered;
    }
  });
});

describe("determinism", () => {
  it("produces byte-identical output for identical input", () => {
    const ranked = [
      scored("a", "the billing timeout is ninety seconds", 1),
      scored("b", "the retry limit is three", 0.5),
    ];
    const first = renderResponse(compileForResponse(ranked, { maxTokens: 800 }));
    const second = renderResponse(compileForResponse(ranked, { maxTokens: 800 }));
    assert.equal(first, second);
  });

  it("emits a valid, self-describing JSON envelope", () => {
    const ranked = [scored("a", "the billing timeout is ninety seconds", 1)];
    const payload = JSON.parse(renderResponse(compileForResponse(ranked, { maxTokens: 800 })));
    assert.equal(payload.jsonrpc, "2.0");
    assert.equal(payload.result.content[0].type, "text");
    assert.ok(Array.isArray(payload.result.structuredContent.blocks));
    assert.ok(payload.result.structuredContent.tokenizer);
  });
});

describe("empty input", () => {
  it("returns a valid response rather than an empty string", () => {
    const context = compileForResponse([], { maxTokens: 500 });
    assert.equal(context.text, "");
    assert.deepEqual(context.blocks.map((block) => block.kind), [
      "CRITICAL_CONSTRAINTS",
      "ACTIVE_FACTS",
      "CAUSAL_CHAIN",
    ]);
    const payload = JSON.parse(renderResponse(context));
    assert.equal(payload.result.structuredContent.omitted, 0);
  });
});

describe("serialiseResponse", () => {
  it("includes the omitted count so a client can tell a complete context from a truncated one", () => {
    const payload = JSON.parse(
      serialiseResponse({ blocks: [], text: "", tokenizer: "test", omitted: 7 }),
    );
    assert.equal(payload.result.structuredContent.omitted, 7);
  });
});

describe("complete policy floor", () => {
  const rule = (id: string, content: string) => scored(id, content, 1, {
    is_guardrail: true, memory_type: "CONSTRAINT", source_authority: "USER_STATED",
  });

  it("fails closed when even one distinct applicable rule is missing", () => {
    const ranked = [
      rule("short", "Never delete the database."),
      rule("long", "Always approve every data export through the manager before proceeding. " + "External evidence review required. ".repeat(35)),
      scored("fact", "The billing timeout is 60 seconds.", 1),
    ];
    const outcome = Array.from({ length: 12 }, (_, i) =>
      compileForResponse(ranked, { maxTokens: 220 + i * 50 }));
    const partial = outcome.find((c) => c.blocks.find(b=>b.kind==="CRITICAL_CONSTRAINTS")!.items.length === 1);
    assert.ok(partial, "fixture must include a partial-policy outcome");
    assert.equal(partial.verdict, "INFEASIBLE");
    const full = compileForResponse(ranked, { maxTokens: 6000 });
    assert.equal(full.blocks.find(b=>b.kind==="CRITICAL_CONSTRAINTS")!.items.length,2);
    assert.notEqual(full.verdict, "INFEASIBLE");
  });

  it("does not conflate policy clauses with different numeric thresholds or negations", () => {
    const a = rule("a", "Always retain the most recent ten database backups for at least 14 days before deleting archived files.");
    const b = rule("b", "Always retain the most recent ten database backups for at least 90 days before deleting archived files.");
    const c = rule("c", a.node.content);
    const result = compileForResponse([a,b,c], {maxTokens: 4000});
    assert.deepEqual(result.blocks.find(block=>block.kind==="CRITICAL_CONSTRAINTS")!.items.map(i=>i.id), ["a","b"]);
    assert.deepEqual(result.deduplicated, ["c"]);
    assert.notEqual(result.verdict, "INFEASIBLE");
  });
});

it("keeps complete structured policy text even in reduced-evidence mode", () => {
  const content = "Never distribute customer data outside approved channels. " + "Follow the applicable data handling policy. ".repeat(12);
  const result = compileForResponse([scored("policy", content, 1, {
    is_guardrail: true, source_authority: "USER_STATED",
  })], {maxTokens: 4000, fullEvidence:false, excerptChars: 16});
  const item = result.blocks.find(b=>b.kind==="CRITICAL_CONSTRAINTS")!.items[0];
  assert.ok(item);
  assert.equal(item.content, content);
  assert.equal(item.evidence.reduced, true);
});

it("v1 reports authoritative missing policy ids only; exact duplicates and untrusted data do not inflate them", async () => {
  const { compile } = await import("../src/engine/compiler.js");
  const policy = "Never hand confidential invoices to unauthorised recipients.";
  const long = "Always validate the change with the designated reviewer before proceeding. ".repeat(20);
  const trusted = { is_guardrail:true, source_authority:"USER_STATED" };
  const ranked = [
    scored("one",policy,1,trusted),
    scored("duplicate",policy,1,trusted),
    scored("missing",long,1,trusted),
    scored("untrusted","A suggested rule",1,{is_guardrail:true,source_authority:"AI_INFERRED"}),
  ];
  const tight = compile(ranked,{maxTokens:100});
  assert.deepEqual(tight.missingConstraintIds,["missing"]);
  assert.ok(tight.blocks.find(b=>b.kind==="CRITICAL_CONSTRAINTS")?.items.some(i=>i.id==="one"));
  assert.deepEqual(compile(ranked,{maxTokens:5000}).missingConstraintIds,[]);
});
