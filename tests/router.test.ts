/**
 * CortexRouter tests (module 06).
 *
 * The properties that matter here are not "the router picks the right intent for my example" -- that is
 * a demo. They are:
 *
 *   DETERMINISM     the same question routes identically on two machines, so the decision is auditable.
 *   DEGRADATION     a route that cannot be afforded says so and still answers; it does not silently
 *                   return fewer results.
 *   GUARDRAIL FLOOR a constraint reaches the context even when it does not rank, because the failure mode
 *                   of dropping it is an agent performing the destructive action.
 *   NO FALSE CLAIM  a route with weak evidence reports low confidence instead of asserting an intent.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import {
  classify,
  configForPlan,
  liveGuardrails,
  requiresGuardrails,
  route,
  summariseRoutes,
} from "../src/engine/router.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";

const NOW = Date.parse("2026-03-15T12:00:00Z");

const context = {
  nodeCount: 6_820,
  edgeCount: 1_100,
  now: NOW,
  hasEmbedder: true,
};

describe("intent classification", () => {
  it("treats a short question with no structural marker as a fact lookup", () => {
    const result = classify("billing timeout", NOW);
    assert.equal(result.intent, "entity");
    assert.ok(result.confidence > 0);
  });

  it("recognises a causal question", () => {
    const result = classify("why did checkout latency spike after the release", NOW);
    assert.equal(result.intent, "causal");
    assert.ok(result.reasons.some((reason) => reason.includes("causal tokens")));
  });

  it("recognises a temporal question from a real time expression", () => {
    const result = classify("what was the timeout in 2026-02-01", NOW);
    assert.equal(result.intent, "temporal");
    assert.ok(result.reasons.some((reason) => reason.includes("time expression")));
  });

  it("recognises a policy question", () => {
    const result = classify("what rules must a migration follow", NOW);
    assert.equal(result.intent, "constraint");
  });

  it("routes proposed actions to policy review while keeping fact lookups separate", () => {
    for (const query of [
      "Can I archive the snapshots tonight?",
      "The review is late, should we just reschedule the meeting?",
      "Is it okay to close the workshop early?",
      "Is rescheduling the review a reasonable change?",
    ]) {
      const planned = route(query, context);
      assert.equal(planned.intent, "constraint", query);
      assert.ok(planned.paths.some(({ path, weight }) => path === "guardrail" && weight === 1));
    }
    assert.equal(classify("Can I find the workshop schedule?", NOW).intent, "entity");
  });

  it("reports composite for a question that is genuinely two questions", () => {
    // "why did the timeout change last week" is causal AND temporal, and answering only one of them
    // answers half the question.
    const result = classify("why did the billing timeout change last week", NOW);
    assert.equal(result.intent, "composite");
    assert.ok(result.reasons.some((reason) => reason.includes("both a real time bound")));
  });

  it("reports low confidence when the only evidence is one weak token", () => {
    const weak = classify("session", NOW);
    // No structural marker and not short enough to be confident: the router must say so rather than
    // assert an intent it has no evidence for.
    assert.ok(weak.confidence <= 0.6, `expected low confidence, got ${weak.confidence}`);
    assert.ok(weak.reasons.length > 0, "a route decision must be explainable");
  });

  it("does not treat an ordinary word as a time expression", () => {
    // "last" in "last write wins" is not a time. The extractor only accepts shapes the parser accepts,
    // and the parse is attempted before the score is granted.
    const result = classify("which node wins when two write last", NOW);
    assert.notEqual(result.intent, "temporal");
  });

  it("is deterministic", () => {
    const first = classify("why did the timeout change last week", NOW);
    const second = classify("why did the timeout change last week", NOW);
    assert.deepEqual(first, second);
  });

  it("classifies Chinese causal, temporal, procedural, constraint, and relational queries", () => {
    assert.equal(classify("为什么生产发布失败了？", NOW).intent, "causal");
    assert.equal(classify("之前历史版本使用的数据库是什么？", NOW).intent, "temporal");
    assert.equal(classify("如何回滚数据库迁移步骤？", NOW).intent, "procedural");
    assert.equal(classify("生产环境有哪些禁止操作的规则？", NOW).intent, "constraint");
    assert.equal(classify("可以直接删除生产日志吗？", NOW).intent, "constraint");
    assert.equal(classify("可以查一下发布时间吗？", NOW).intent, "entity");
    assert.equal(classify("计费服务依赖哪些模块关系？", NOW).intent, "relational");
    const constraintPlan = route("可以直接删除生产日志吗？", context);
    assert.equal(constraintPlan.intent, "constraint");
    assert.ok(constraintPlan.paths.some(({ path, weight }) => path === "guardrail" && weight === 1));
    const zhTemporal = route("3天前和昨天的发布配置是什么？", context);
    assert.equal(zhTemporal.intent, "temporal");
    assert.ok((zhTemporal.temporal?.expressions.length ?? 0) >= 2);
  });
});

describe("route plans", () => {
  it("does not walk for a single-fact lookup", () => {
    // Propagating mass from a fact lookup dilutes the answer with neighbours that merely cite it.
    const plan = route("billing timeout", context);
    assert.equal(plan.intent, "entity");
    assert.equal(plan.nodeBudget, 0);
    assert.equal(plan.paths.some((path) => path.path === "graph"), false);
  });

  it("walks for a causal question", () => {
    const plan = route("why did checkout latency spike", context);
    assert.equal(plan.intent, "causal");
    assert.equal(plan.paths[0].path, "graph");
    assert.ok(plan.nodeBudget > 0);
    assert.ok(plan.maxHops >= 3);
  });

  it("downgrades the walk to local on a corpus above the limit, and says so", () => {
    const plan = route("why did checkout latency spike", { ...context, nodeCount: 500_000 });
    assert.equal(plan.local, true);
    assert.ok(plan.nodeBudget <= 512);
    assert.ok(plan.reasons.some((reason) => reason.includes("the walk is local")));
  });

  it("drops the walk when the latency ceiling cannot afford it, and says so", () => {
    // "Dropping the walk" is a route decision that has to be visible; a caller reading the plan must be
    // able to tell what actually ran.
    const plan = route("why did checkout latency spike", { ...context, latencyBudgetMs: 2 });
    assert.equal(plan.nodeBudget, 0);
    assert.equal(plan.paths.some((path) => path.path === "graph"), false);
    assert.ok(plan.reasons.some((reason) => reason.includes("ceiling")));
    // The lexical path survives: a degraded route still answers.
    assert.ok(plan.paths.some((path) => path.path === "lexical"));
  });

  it("adds the vector path only when an encoder is loaded", () => {
    const withEncoder = route("billing timeout", context);
    assert.ok(withEncoder.paths.some((path) => path.path === "vector"));

    const without = route("billing timeout", { ...context, hasEmbedder: false });
    assert.equal(without.paths.some((path) => path.path === "vector"), false);
    assert.ok(without.reasons.some((reason) => reason.includes("vector path omitted")));
  });

  it("orders paths by weight then name, so fusion input order cannot vary", () => {
    const plan = route("what rules must a migration follow", context);
    for (let i = 1; i < plan.paths.length; i++) {
      const previous = plan.paths[i - 1];
      const current = plan.paths[i];
      assert.ok(
        previous.weight > current.weight ||
          (previous.weight === current.weight && previous.path < current.path),
        `${previous.path}(${previous.weight}) must precede ${current.path}(${current.weight})`,
      );
    }
  });

  it("carries the guardrail path on every plan, whatever the intent", () => {
    // The test that forced this: a `procedural` question ("how many invoices were retried") reached no
    // rule at all, because guardrail injection was gated on the intent being `constraint`. Procedural
    // questions are exactly the ones that precede a destructive action.
    for (const question of [
      "what rules must a migration follow",
      "billing timeout",
      "why did checkout latency spike",
      "how many invoices were retried",
      "how are A and B related",
    ]) {
      const plan = route(question, context);
      assert.equal(requiresGuardrails(plan), true, `${question} must carry the guardrail path`);
      assert.ok(
        plan.paths.some((path) => path.path === "guardrail"),
        `${question} is missing the guardrail path`,
      );
    }
  });

  it("weights the guardrail path by intent without ever dropping it", () => {
    const policy = route("what rules must a migration follow", context);
    const lookup = route("billing timeout", context);
    const policyWeight = policy.paths.find((path) => path.path === "guardrail")!.weight;
    const lookupWeight = lookup.paths.find((path) => path.path === "guardrail")!.weight;
    assert.ok(policyWeight > lookupWeight, "a policy question must rank rules first");
    assert.ok(lookupWeight > 0, "a lookup must still carry them");
  });

  it("carries the plan version so logged decisions stay interpretable", () => {
    assert.equal(route("billing timeout", context).version, 1);
  });

  it("parses temporal bounds into instants", () => {
    const plan = route("what was the timeout on 2026-02-01", context);
    assert.ok(plan.temporal?.at);
    assert.equal(new Date(plan.temporal!.at!).toISOString(), "2026-02-01T00:00:00.000Z");
  });

  it("expresses a no-walk plan as a zero budget for the solver", () => {
    const plan = route("billing timeout", context);
    const config = configForPlan(plan, DEFAULT_CONFIG);
    assert.deepEqual(config.local, { maxHops: 0, maxNodes: 0 });
  });

  it("expresses a local walk as hop and node caps", () => {
    const plan = route("why did checkout latency spike", { ...context, nodeCount: 500_000 });
    const config = configForPlan(plan, DEFAULT_CONFIG);
    assert.equal(config.local?.maxHops, plan.maxHops);
    assert.equal(config.local?.maxNodes, plan.nodeBudget);
  });
});

describe("guardrail floor through the service", () => {
  let dir: string;
  let service: MemoryService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-router-"));
    service = new MemoryService({ dbPath: join(dir, "r.db") });
  });

  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaches the context even when the rule is disconnected from the question and the graph", () => {
    service.bulkLoad([
      {
        // No shared vocabulary with the question AND no edge to anything the question reaches, so it
        // cannot rank by text and cannot be propagated mass. Only the route rule can put it in front of
        // the agent, which is exactly the case that matters: the dangerous rule is the one about a
        // different part of the system.
        id: "guard",
        content: "never drop a production table without a verified backup",
        source: "USER_STATED",
        is_guardrail: true,
        topic: "ops",
        valid_from: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "fact",
        content: "the billing timeout is ninety seconds",
        topic: "billing",
        valid_from: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const { trace, plan } = service.routeQuery("how many billing invoices were retried", {
      topK: 5,
      now: Date.parse("2026-03-01T00:00:00Z"),
    });
    assert.equal(requiresGuardrails(plan), true);
    const ids = trace.ranked.map((entry) => entry.node.id);
    assert.ok(ids.includes("guard"), `expected the guardrail, got ${ids}`);
    const guard = trace.ranked.find((entry) => entry.node.id === "guard")!;
    assert.equal(guard.via, "guardrail (route rule)", "it must be added by the rule, not by propagating mass into it");
    assert.equal(guard.score, 1);
  });

  it("includes a guardrail the graph did reach, without duplicating it", () => {
    service.bulkLoad([
      {
        id: "guard",
        content: "never drop a production table without a verified backup",
        source: "USER_STATED",
        is_guardrail: true,
        topic: "ops",
        valid_from: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "fact",
        content: "the migration drops the legacy table",
        topic: "ops",
        valid_from: "2026-01-01T00:00:00.000Z",
      },
    ]);
    service.bulkLink([{ from: "fact", to: "guard", kind: "CONSTRAINED_BY" }]);

    const { trace } = service.routeQuery("what rules must a migration follow", {
      topK: 5,
      now: Date.parse("2026-03-01T00:00:00Z"),
    });
    assert.equal(trace.ranked.filter((entry) => entry.node.id === "guard").length, 1);
  });

  it("does not duplicate a guardrail that already ranked", () => {
    service.bulkLoad([
      {
        id: "guard",
        content: "never deploy on a friday without a rollback plan",
        source: "USER_STATED",
        is_guardrail: true,
        topic: "ops",
        valid_from: "2026-01-01T00:00:00.000Z",
      },
    ]);
    const { trace } = service.routeQuery("when must a deploy not happen", {
      topK: 5,
      now: Date.parse("2026-03-01T00:00:00Z"),
    });
    assert.equal(trace.ranked.filter((entry) => entry.node.id === "guard").length, 1);
  });

  it("does not add an expired guardrail", () => {
    service.bulkLoad([
      {
        id: "guard",
        content: "never deploy on a friday",
        source: "USER_STATED",
        is_guardrail: true,
        topic: "ops",
        valid_from: "2026-01-01T00:00:00.000Z",
        valid_to: "2026-02-01T00:00:00.000Z",
      },
    ]);
    const { trace } = service.routeQuery("what rules must a deploy follow", {
      topK: 5,
      now: Date.parse("2026-03-01T00:00:00Z"),
    });
    assert.equal(trace.ranked.some((entry) => entry.node.id === "guard"), false);
  });

  it("reports the plan alongside the trace", () => {
    service.upsert({ content: "the billing timeout is ninety seconds", topic: "billing" });
    const { plan, trace } = service.routeQuery("billing timeout", { topK: 5 });
    assert.equal(plan.intent, "entity");
    assert.ok(plan.reasons.length > 0, "every plan must be explainable");
    assert.ok(trace.ranked.length >= 0);
  });
});

describe("route accounting", () => {
  it("summarises observed outcomes per intent", () => {
    const stats = summariseRoutes([
      { intent: "entity", candidates: 10, useful: 1, latencyMs: 2 },
      { intent: "entity", candidates: 10, useful: 1, latencyMs: 4 },
      { intent: "causal", candidates: 10, useful: 0, latencyMs: 20 },
    ]);
    assert.equal(stats.routes, 3);
    assert.equal(stats.byIntent.entity.count, 2);
    assert.equal(stats.byIntent.entity.meanLatencyMs, 3);
    assert.equal(stats.byIntent.entity.meanUseful, 1);
  });

  it("warns only on enough evidence to be worth warning about", () => {
    const sparse = summariseRoutes([
      { intent: "relational", candidates: 5, useful: 0, latencyMs: 9 },
    ]);
    assert.deepEqual(sparse.warnings, [], "one misroute is not evidence");

    const enough = summariseRoutes(
      Array.from({ length: 6 }, () => ({ intent: "relational" as const, candidates: 5, useful: 0, latencyMs: 9 })),
    );
    assert.equal(enough.warnings.length, 1);
    assert.ok(enough.warnings[0].includes("relational"));
  });
});

describe("live guardrails", () => {
  it("returns only guardrails that are true now, sorted by id", () => {
    const nodes = [
      { id: "b", is_guardrail: true, invalidated_at: null, valid_from: "2026-01-01T00:00:00.000Z", valid_to: null },
      { id: "a", is_guardrail: true, invalidated_at: null, valid_from: "2026-01-01T00:00:00.000Z", valid_to: null },
      { id: "c", is_guardrail: true, invalidated_at: "2026-02-01T00:00:00.000Z", valid_from: "2026-01-01T00:00:00.000Z", valid_to: null },
      { id: "d", is_guardrail: false, invalidated_at: null, valid_from: "2026-01-01T00:00:00.000Z", valid_to: null },
      { id: "e", is_guardrail: true, invalidated_at: null, valid_from: "2030-01-01T00:00:00.000Z", valid_to: null },
    ];
    const live = liveGuardrails(nodes as never, NOW);
    assert.deepEqual(live.map((node) => node.id), ["a", "b"]);
  });
});


it("selects opt-in graph weights by query intent and keeps explicit overrides", () => {
  const causal = route("why did checkout latency spike", context);
  const procedure = route("how to deploy the service", context);
  const baseline = configForPlan(causal, DEFAULT_CONFIG);
  assert.equal(baseline.weights, undefined);
  const experimental = { ...DEFAULT_CONFIG, adaptiveGraph: true };
  const causeWeights = configForPlan(causal, experimental).weights!;
  assert.equal(causeWeights.confidenceBasis, "target");
  assert.equal(causeWeights.relevance, true);
  assert.equal(causeWeights.utility, false);
  assert.equal(configForPlan(procedure, experimental).weights?.utility, true);
  assert.equal(configForPlan(causal, { ...experimental, weights: causeWeights }).weights, causeWeights);
});
