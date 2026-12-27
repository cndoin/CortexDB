/**
 * Memory types and lifecycles (module 09).
 *
 * Three properties matter, and each has a destructive failure mode if it is wrong:
 *
 *   DECAY IS A VIEW       nothing is deleted for aging. Deleting on decay makes the store's history a function
 *                         of when you looked at it.
 *   CONSTRAINTS DO NOT DECAY  a rule that fades is a rule that silently stops being enforced.
 *   SUPERSESSION IS TYPED  replacing a rule or an event must be refused, not warned about, because the store
 *                         would otherwise record the act as ordinary maintenance.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import {
  TYPE_PROFILES,
  budgetShare,
  byType,
  canSupersede,
  classifyMemory,
  decayFor,
  lifecycleOf,
  profileOf,
  typedActivity,
  typeOf,
} from "../src/engine/memory-types.js";
import { makeNode } from "../src/engine/node.js";
import { MemoryService } from "../src/storage/service.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("profiles", () => {
  it("orders the half-lives the way the use cases require", () => {
    const half = (type: keyof typeof TYPE_PROFILES) => TYPE_PROFILES[type].halfLifeSeconds ?? Number.POSITIVE_INFINITY;
    assert.ok(half("WORKING") < half("EPISODIC"));
    assert.ok(half("EPISODIC") < half("SEMANTIC"));
    assert.ok(half("SEMANTIC") < half("PROCEDURAL"));
    assert.ok(half("PROCEDURAL") < half("PORTRAIT"));
    assert.equal(TYPE_PROFILES.CONSTRAINT.halfLifeSeconds, null);
  });

  it("gives every profile a rationale, because the numbers are decisions", () => {
    for (const profile of Object.values(TYPE_PROFILES)) {
      assert.ok(profile.rationale.length > 20, `${profile.type} has no rationale`);
    }
  });
});

describe("type resolution", () => {
  it("reads an empty stored type as SEMANTIC, which is what a pre-typing row means", () => {
    assert.equal(typeOf(makeNode({ id: "a", memory_type: "" })), "SEMANTIC");
  });

  it("honours a stored type", () => {
    assert.equal(typeOf(makeNode({ id: "a", memory_type: "PROCEDURAL" })), "PROCEDURAL");
  });

  it("treats a guardrail as a CONSTRAINT whatever its stored type says", () => {
    // A stored type that disagrees with the flag is a writer bug, not a reason to treat a rule as a fact.
    assert.equal(typeOf(makeNode({ id: "a", memory_type: "SEMANTIC", is_guardrail: true })), "CONSTRAINT");
  });

  it("ignores an unknown stored type rather than trusting it", () => {
    assert.equal(typeOf(makeNode({ id: "a", memory_type: "NOT_A_TYPE" })), "SEMANTIC");
  });

  it("treats inherited object keys in existing rows as unknown types", () => {
    const fallback = makeNode({ id: "fallback", memory_type: "SEMANTIC" });
    for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const node = makeNode({ id: key, memory_type: key });
      assert.equal(typeOf(node), "SEMANTIC", key);
      assert.equal(profileOf(node), TYPE_PROFILES.SEMANTIC, key);
      assert.deepEqual(lifecycleOf(node), lifecycleOf(fallback), key);
      assert.equal(decayFor(node, 3600), decayFor(fallback, 3600), key);
      assert.equal(typedActivity(node, 3600), typedActivity(fallback, 3600), key);
      assert.deepEqual(byType([node]).SEMANTIC, [node], key);
      assert.deepEqual(canSupersede(node, fallback), canSupersede(fallback, fallback), key);
      assert.equal(typeOf(makeNode({ id: key, memory_type: key, is_guardrail: true })), "CONSTRAINT", key);
    }
  });
});

describe("decay", () => {
  it("leaves a constraint at exactly one, however old", () => {
    // Not 0.9999. A rule that decays eventually falls below every threshold, and that is a rule that stops being
    // enforced without anyone deciding it should.
    const rule = makeNode({ id: "r", memory_type: "CONSTRAINT", alpha: 1 });
    assert.equal(decayFor(rule, 0), 1);
    assert.equal(decayFor(rule, 86_400), 1);
    assert.equal(decayFor(rule, 365 * 86_400 * 50), 1);
  });

  it("halves a fact at its half-life", () => {
    const fact = makeNode({ id: "f", memory_type: "SEMANTIC" });
    const half = TYPE_PROFILES.SEMANTIC.halfLifeSeconds!;
    assert.ok(Math.abs(decayFor(fact, half) - 0.5) < 1e-9);
    assert.ok(Math.abs(decayFor(fact, half * 2) - 0.25) < 1e-9);
  });

  it("decays working state far faster than a fact", () => {
    const working = makeNode({ id: "w", memory_type: "WORKING" });
    const fact = makeNode({ id: "f", memory_type: "SEMANTIC" });
    assert.ok(decayFor(working, 86_400) < decayFor(fact, 86_400));
  });

  it("does not decay a negative age", () => {
    assert.equal(decayFor(makeNode({ id: "f", memory_type: "EPISODIC" }), -100), 1);
  });

  it("applies the type weight as well as the decay", () => {
    const rule = makeNode({ id: "r", memory_type: "CONSTRAINT", alpha: 1 });
    assert.equal(typedActivity(rule, 86_400), TYPE_PROFILES.CONSTRAINT.weight);
  });
});

describe("classification", () => {
  it("classifies a prohibition as a CONSTRAINT", () => {
    const result = classifyMemory("never drop a production table without a verified backup");
    assert.equal(result.type, "CONSTRAINT");
    assert.equal(result.confidence, "high");
  });

  it("classifies a declared guardrail as a CONSTRAINT regardless of its prose", () => {
    assert.equal(classifyMemory("save a copy of invoices", { is_guardrail: true }).type, "CONSTRAINT");
  });

  it("classifies a sequenced procedure as PROCEDURAL", () => {
    const result = classifyMemory("to roll back: first stop the service, then restore the snapshot");
    assert.equal(result.type, "PROCEDURAL");
  });

  it("does not classify a bare imperative as a procedure", () => {
    // "deploy the service" is a fact about what one does, not a runbook. Promoting it to PROCEDURAL would give it
    // a 180-day half-life on no evidence.
    assert.notEqual(classifyMemory("deploy the billing service").type, "PROCEDURAL");
  });

  it("classifies an event report as EPISODIC", () => {
    assert.equal(classifyMemory("we deployed the billing service at 14:20 yesterday").type, "EPISODIC");
  });

  it("classifies a person's preference as PORTRAIT", () => {
    assert.equal(classifyMemory("the on-call lead prefers paging over email").type, "PORTRAIT");
  });

  it("classifies scratch state as WORKING", () => {
    assert.equal(classifyMemory("currently investigating the ledger lock timeout").type, "WORKING");
  });

  it("falls back to SEMANTIC with low confidence when nothing matches", () => {
    const result = classifyMemory("the billing timeout is ninety seconds");
    assert.equal(result.type, "SEMANTIC");
    assert.equal(result.confidence, "low");
  });

  it("never guesses CONSTRAINT, because the failure mode is destructive", () => {
    // The one mistake with a security consequence: promoting a fact to a rule means the engine refuses a
    // legitimate action on the strength of a sentence nobody meant as policy. Only the narrow prohibition shapes
    // qualify, and a neutral sentence must not.
    for (const sentence of [
      "the billing timeout is ninety seconds",
      "the ledger service runs on three replicas",
      "the migration took four hours",
      "the queue depth peaked at ten thousand",
    ]) {
      assert.notEqual(classifyMemory(sentence).type, "CONSTRAINT", `"${sentence}" must not become a rule`);
    }
  });

  it("explains which rule decided", () => {
    assert.ok(classifyMemory("never deploy on a friday").because.includes("prohibition"));
  });

  it("is deterministic", () => {
    const first = classifyMemory("we deployed the billing service at 14:20 yesterday");
    const second = classifyMemory("we deployed the billing service at 14:20 yesterday");
    assert.deepEqual(first, second);
  });
});

describe("supersession", () => {
  it("refuses to supersede a CONSTRAINT", () => {
    const rule = makeNode({ id: "r", memory_type: "CONSTRAINT", is_guardrail: true });
    const replacement = makeNode({ id: "r2", memory_type: "CONSTRAINT" });
    const verdict = canSupersede(rule, replacement);
    assert.equal(verdict.allowed, false);
    assert.match(verdict.reason, /silently stops enforcing/);
  });

  it("refuses to supersede an EPISODIC fact", () => {
    const event = makeNode({ id: "e", memory_type: "EPISODIC" });
    const verdict = canSupersede(event, makeNode({ id: "e2", memory_type: "EPISODIC" }));
    assert.equal(verdict.allowed, false);
    assert.match(verdict.reason, /what happened/);
  });

  it("allows superseding a SEMANTIC fact", () => {
    const fact = makeNode({ id: "f", memory_type: "SEMANTIC" });
    assert.equal(canSupersede(fact, makeNode({ id: "f2", memory_type: "SEMANTIC" })).allowed, true);
  });
});

describe("enforcement in the write path", () => {
  let dir: string;
  let service: MemoryService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-types-"));
    service = new MemoryService({ dbPath: join(dir, "t.db") });
  });

  afterEach(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("refuses to supersede a rule through the store", () => {
    // The helper being right is not enough: the write path is where the rule has to hold, or the store records the
    // act as ordinary maintenance and nobody ever sees that a rule stopped being enforced.
    service.upsert({ id: "rule", content: "never drop a production table", is_guardrail: true });

    assert.throws(
      () =>
        service.upsert({
          id: "rule2",
          content: "dropping a production table is fine now",
          is_guardrail: true,
          replaces: ["rule"],
        }),
      /Refusing to supersede rule/,
    );

    // And the rule is still there, still live: a refused write must not have partially applied.
    const stored = service.store.getNode("rule")!;
    assert.equal(stored.invalidated_at, null);
    assert.equal(service.store.getNode("rule2"), undefined);
  });

  it("allows invalidating a rule, which is the auditable equivalent", () => {
    service.upsert({ id: "rule", content: "never drop a production table", is_guardrail: true });
    service.bulkInvalidate([{ id: "rule", at: new Date().toISOString(), invalidate: true }]);
    assert.notEqual(service.store.getNode("rule")!.invalidated_at, null);
  });

  it("classifies a fact on write and persists the type", () => {
    service.upsert({ id: "fact", content: "the billing timeout is ninety seconds" });
    service.upsert({ id: "run", content: "to roll back: first stop the service, then restore the snapshot" });
    service.upsert({ id: "rule", content: "never drop a production table", is_guardrail: true });

    assert.equal(typeOf(service.allNodesAsNodes().find((node) => node.id === "fact")!), "SEMANTIC");
    assert.equal(typeOf(service.allNodesAsNodes().find((node) => node.id === "run")!), "PROCEDURAL");
    assert.equal(typeOf(service.allNodesAsNodes().find((node) => node.id === "rule")!), "CONSTRAINT");
  });

  it("survives a reopen: the type is in the database, not in memory", () => {
    const dbPath = join(dir, "t.db");
    service.upsert({ id: "run", content: "to roll back: first stop the service, then restore the snapshot" });
    service.close();

    service = new MemoryService({ dbPath });
    const node = service.allNodesAsNodes().find((candidate) => candidate.id === "run")!;
    assert.equal(node.memory_type, "PROCEDURAL");
    assert.equal(typeOf(node), "PROCEDURAL");
  });

  it("still supersedes an ordinary fact", () => {
    // The guard must not break the normal case, which is most of the traffic.
    service.upsert({ id: "old", content: "the billing timeout is thirty seconds" });
    service.upsert({ id: "new", content: "the billing timeout is ninety seconds", replaces: ["old"] });
    assert.notEqual(service.store.getNode("old")!.invalidated_at, null);
  });
});

describe("lifecycle reporting", () => {
  it("marks a constraint permanent and a fact not", () => {
    assert.equal(lifecycleOf(makeNode({ id: "r", memory_type: "CONSTRAINT" })).permanent, true);
    assert.equal(lifecycleOf(makeNode({ id: "f", memory_type: "SEMANTIC" })).permanent, false);
  });

  it("groups nodes by type deterministically", () => {
    const grouped = byType([
      makeNode({ id: "b", memory_type: "SEMANTIC" }),
      makeNode({ id: "a", memory_type: "SEMANTIC" }),
      makeNode({ id: "c", memory_type: "CONSTRAINT", is_guardrail: true }),
    ]);
    assert.deepEqual(grouped.SEMANTIC.map((node) => node.id), ["a", "b"]);
    assert.deepEqual(grouped.CONSTRAINT.map((node) => node.id), ["c"]);
    assert.deepEqual(grouped.EPISODIC, []);
  });

  it("reports the profile for a node", () => {
    assert.equal(profileOf(makeNode({ id: "f", memory_type: "PROCEDURAL" })).type, "PROCEDURAL");
  });
});

describe("budget share", () => {
  it("reserves the most for constraints and none for scratch state", () => {
    assert.ok(budgetShare("CONSTRAINT") > budgetShare("SEMANTIC"));
    assert.ok(budgetShare("SEMANTIC") > budgetShare("EPISODIC"));
    assert.equal(budgetShare("WORKING"), 0);
  });

  it("sums to one, so the shares are a partition rather than a wish", () => {
    const total =
      budgetShare("CONSTRAINT") + budgetShare("SEMANTIC") + budgetShare("PROCEDURAL") +
      budgetShare("PORTRAIT") + budgetShare("EPISODIC") + budgetShare("WORKING");
    assert.ok(Math.abs(total - 1) < 1e-9, `shares sum to ${total}`);
  });
});
