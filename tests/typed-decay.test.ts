/**
 * Per-type decay reaching the solver (module 09).
 *
 * THE DEFECT THESE TESTS LOCK. `memory-types.ts` defines six profiles with their own half-lives, including
 * CONSTRAINT with `halfLifeSeconds: null` meaning "does not decay". The solver's `decayWeight` read only
 * `config.tau0` and never consulted the profile, so six types produced ONE decay curve -- measured identical at
 * 0.090000 for every type after thirty days. A documented feature that the ranking never used.
 *
 * WHY THIS MATTERS MORE THAN A TUNING VALUE. A CONSTRAINT that decays is a rule that eventually falls below a
 * ranking threshold and stops being surfaced. The failure is silent: no error, no warning, just a safety rule that
 * is no longer in front of the model. That is the specific consequence the CONSTRAINT profile exists to prevent.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";
import { activityWeight, seedWeight } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { TYPE_PROFILES, typeOf, profileOf, typedActivity } from "../src/engine/memory-types.js";
import { makeNode } from "../src/engine/node.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const DAY = 86_400_000;

let dir: string;
let service: MemoryService;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-decay-"));
  service = new MemoryService({ dbPath: join(dir, "d.db") });
  service.refresh(NOW);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One node per type, written at the same instant so age cannot confound the comparison. */
function seedAllTypes(): string[] {
  const types = Object.keys(TYPE_PROFILES) as (keyof typeof TYPE_PROFILES)[];
  for (const type of types) {
    service.upsert({ id: `mem_${type}`, content: `a fact of type ${type}`, memory_type: type });
  }
  return types as string[];
}

/** The activity weight one node has at a given clock. */
function weightAt(id: string, now: number): number {
  const row = service.store.getNode(id)!;
  return activityWeight(row as never, { ...DEFAULT_CONFIG, now });
}

describe("the profiles are what the solver reads", () => {
  it("a CONSTRAINT does not decay at any age", () => {
    // The core claim. `halfLifeSeconds: null` must mean "return alpha", not "a very large number that eventually
    // wins" -- an old rule must score exactly what a new one scores.
    service.upsert({
      id: "mem_rule",
      content: "never drop a table without a verified backup",
      is_guardrail: true,
      source: "USER_STATED",
      memory_type: "CONSTRAINT",
    });
    const fresh = weightAt("mem_rule", NOW);
    const ancient = weightAt("mem_rule", NOW + 3650 * DAY);

    assert.equal(ancient, fresh, "a constraint's weight must not change with age");
    assert.ok(fresh > 0);
  });

  it("types produce different weights at the same age", () => {
    // MEASURED BEFORE THE FIX: all six were 0.090000. Asserting distinctness is what stops the profile from being
    // silently disconnected again -- a comment saying "per-type decay" cannot fail.
    seedAllTypes();
    const later = NOW + 30 * DAY;
    const weights = new Map<string, number>();
    for (const type of Object.keys(TYPE_PROFILES)) {
      weights.set(type, weightAt(`mem_${type}`, later));
    }

    const distinct = new Set([...weights.values()].map((value) => value.toFixed(6)));
    assert.ok(
      distinct.size >= 4,
      `expected at least four distinct decay weights across six types; got ${distinct.size}: ${[...weights.entries()].map(([k, v]) => `${k}=${v.toFixed(4)}`).join(", ")}`,
    );
  });

  it("orders the types by how fast they forget", () => {
    // The ORDER is the design, not just distinctness. A rule outranks a procedure, which outranks a fact, which
    // outranks an event, which outranks scratch state. If the order inverted, an old working-memory note would
    // outrank a standing rule and the numbers above would still look "different".
    seedAllTypes();
    const later = NOW + 30 * DAY;
    const rule = weightAt("mem_CONSTRAINT", later);
    const procedure = weightAt("mem_PROCEDURAL", later);
    const fact = weightAt("mem_SEMANTIC", later);
    const event = weightAt("mem_EPISODIC", later);
    const working = weightAt("mem_WORKING", later);

    assert.ok(rule > procedure, `CONSTRAINT (${rule.toFixed(4)}) should outrank PROCEDURAL (${procedure.toFixed(4)})`);
    assert.ok(procedure > fact, `PROCEDURAL (${procedure.toFixed(4)}) should outrank SEMANTIC (${fact.toFixed(4)})`);
    assert.ok(fact > event, `SEMANTIC (${fact.toFixed(4)}) should outrank EPISODIC (${event.toFixed(4)})`);
    assert.ok(event >= working, `EPISODIC (${event.toFixed(4)}) should not decay faster than WORKING (${working.toFixed(4)})`);
  });

  it("keeps the validation stretch that reconfirmation earns", () => {
    // THIS IS THE REGRESSION THE FIX ITSELF COULD HAVE INTRODUCED. `gamma * ln(1 + validation_count)` extends the
    // timescale for a reconfirmed fact. Replacing `tau0` with a profile half-life is exactly the kind of change
    // that drops it, and the drop would show up only as "old facts rank lower than they used to" -- a silent
    // quality loss with no failing test.
    const once = makeNode({
      id: "mem_once",
      content: "the cache ttl is five minutes",
      memory_type: "SEMANTIC",
      last_activated_at: new Date(NOW - 10 * DAY).toISOString(),
      validation_count: 0,
    });
    const reconfirmed = { ...once, validation_count: 20 };

    const plain = activityWeight(once, { ...DEFAULT_CONFIG, now: NOW });
    const stretched = activityWeight(reconfirmed, { ...DEFAULT_CONFIG, now: NOW });
    assert.ok(
      stretched > plain,
      `a reconfirmed fact must decay slower: plain ${plain.toFixed(6)} vs stretched ${stretched.toFixed(6)}`,
    );
  });

  it("leaves an untyped row on the config timescale, so a migration changes nothing", () => {
    // A pre-typing database has an empty `memory_type`. `typeOf` reads that as SEMANTIC, and the SEMANTIC profile's
    // half-life is the documented default -- so an old row must rank as it always did. If the profile changed the
    // timescale for untyped rows, a schema migration would silently alter every historical ranking.
    const untyped = makeNode({
      id: "mem_untyped",
      content: "a fact from before typing existed",
      memory_type: "",
      last_activated_at: new Date(NOW - 5 * DAY).toISOString(),
    });
    const explicit = makeNode({
      id: "mem_explicit",
      content: "the same fact, typed",
      memory_type: "SEMANTIC",
      last_activated_at: new Date(NOW - 5 * DAY).toISOString(),
    });

    assert.equal(typeOf(untyped), "SEMANTIC", "an empty type must read as SEMANTIC");
    assert.equal(
      activityWeight(untyped, { ...DEFAULT_CONFIG, now: NOW }),
      activityWeight(explicit, { ...DEFAULT_CONFIG, now: NOW }),
      "an untyped row must rank identically to the SEMANTIC default",
    );
  });
});

describe("the ranking reflects the type", () => {
  it("surfaces an old rule above an old working note", () => {
    // The behavioural consequence, not the weight. A user asking for guidance should reach the standing rule, not a
    // stale scratch note that happens to share vocabulary.
    service.upsert({
      id: "mem_rule_shared",
      content: "the deploy pipeline requires a backup before it runs",
      is_guardrail: true,
      source: "USER_STATED",
      memory_type: "CONSTRAINT",
      topic: "deploy pipeline",
    });
    service.upsert({
      id: "mem_scratch_shared",
      content: "the deploy pipeline ticket is in progress",
      memory_type: "WORKING",
      topic: "deploy pipeline",
    });

    // Move the clock forward so decay has something to do.
    const later = NOW + 30 * DAY;
    const { trace } = service.routeQuery("deploy pipeline", { topK: 5, now: later });
    const ranked = trace.ranked.map((entry) => entry.node.id);

    assert.ok(ranked.includes("mem_rule_shared"), `the rule must still surface; got ${ranked.join(",") || "nothing"}`);
    if (ranked.includes("mem_scratch_shared")) {
      assert.ok(
        ranked.indexOf("mem_rule_shared") < ranked.indexOf("mem_scratch_shared"),
        `the rule must outrank the scratch note; order was ${ranked.join(",")}`,
      );
    }
  });

  it("does not resurrect a fact whose validity closed", () => {
    // Decay and validity are different mechanisms. A type with no decay must still not make a superseded fact
    // answerable -- otherwise making CONSTRAINT permanent would also make constraints un-invalidatable.
    service.upsert({
      id: "mem_old_rule",
      content: "deploys require a manual approval step",
      valid_from: "2024-01-01T00:00:00.000Z",
      source: "USER_STATED",
      memory_type: "CONSTRAINT",
    });
    service.bulkInvalidate([{ id: "mem_old_rule", at: "2024-06-01T00:00:00.000Z" }]);

    const later = NOW + 30 * DAY;
    const { trace } = service.routeQuery("deploys require a manual approval step", { topK: 5, now: later });
    assert.equal(
      trace.ranked.some((entry) => entry.node.id === "mem_old_rule"),
      false,
      "a closed fact must not be returned even with a non-decaying type",
    );
  });
});

describe("seedWeight follows the same profile", () => {
  it("gives a constraint a higher seed than scratch state at the same age", () => {
    // Seeding and ranking read the same weight, so the fix had to reach both. A constraint that seeds lower than a
    // working note would lose before the walk even started.
    service.upsert({ id: "mem_c", content: "never force-push to a shared branch", memory_type: "CONSTRAINT", is_guardrail: true, source: "USER_STATED" });
    service.upsert({ id: "mem_w", content: "never force-push to a shared branch", memory_type: "WORKING" });

    const later = NOW + 30 * DAY;
    const constraint = seedWeight(service.store.getNode("mem_c") as never, { ...DEFAULT_CONFIG, now: later });
    const working = seedWeight(service.store.getNode("mem_w") as never, { ...DEFAULT_CONFIG, now: later });
    assert.ok(constraint > working, `constraint seed ${constraint.toFixed(4)} should exceed working ${working.toFixed(4)}`);
  });

  it("still seeds an invalidated node, so old vocabulary can reach the redirect", () => {
    // The other half of the design, and it must survive this change: seeding is "where does the query enter", not
    // "what may I show". A rule with no decay must not become unseedable, and neither must a superseded fact.
    const first = service.upsert({ id: "mem_v1", content: "the deploy target was staging", memory_type: "SEMANTIC" });
    service.upsert({ id: "mem_v2", content: "the deploy target is production", replaces: [first.node.id], memory_type: "SEMANTIC" });

    const later = NOW + DAY;
    const supersededSeed = seedWeight(service.store.getNode("mem_v1") as never, { ...DEFAULT_CONFIG, now: later });
    assert.ok(supersededSeed > 0, "a superseded fact must remain seedable or the redirect can never fire");
  });
});

describe("the two decay formulas are documented as divergent, not silently unified", () => {
  it("records that decayFor and the solver disagree, with the measured numbers", () => {
    // A FUTURE READER WILL TRY TO "FIX" THIS. `memory-types.ts` exports `typedActivity`, which looks like the
    // obviously-correct per-type decay, and the solver uses something else. Unifying them would either zero a
    // WORKING fact at the floor (losing a fact that is still findable) or remove the CONSTRAINT's 1.2 type weight.
    //
    // This test exists so the divergence is a DECISION with numbers attached rather than a bug someone tidies away.
    // If it starts failing, someone changed one formula -- and then they must change the annotation too.
    const thirtyDays = 30 * 86_400;
    const constraint = makeNode({
      id: "mem_c",
      content: "a rule",
      memory_type: "CONSTRAINT",
      last_activated_at: new Date(NOW - thirtyDays * 1000).toISOString(),
    });
    const working = makeNode({
      id: "mem_w",
      content: "scratch",
      memory_type: "WORKING",
      last_activated_at: new Date(NOW - thirtyDays * 1000).toISOString(),
    });

    // The typed helper: alpha * profile.weight, with a CONSTRAINT at 1.2 and WORKING at a half-life so short it is
    // effectively zero at thirty days -- measured as 6.5e-218, not exactly 0. Asserting `< 1e-200` rather than `=== 0`
    // because the exact value is a float artefact and pinning it would make the test fail on an unrelated change.
    assert.equal(typedActivity(constraint, thirtyDays), 0.72);
    assert.ok(
      typedActivity(working, thirtyDays) < 1e-200,
      `WORKING should be effectively zero, was ${typedActivity(working, thirtyDays)}`,
    );

    // The solver's formula: alpha for a non-decaying type, and a floor that keeps a working note findable.
    assert.equal(activityWeight(constraint, { ...DEFAULT_CONFIG, now: NOW }), 0.6);
    assert.ok(activityWeight(working, { ...DEFAULT_CONFIG, now: NOW }) > 0);
  });

  it("keeps a very old WORKING fact findable, which is why the floor exists", () => {
    // The behavioural reason the solver does not use `typedActivity`. A scratch note that vanishes at a floor is a
    // fact the user cannot retrieve even by naming it exactly -- and "I know I wrote that down" returning nothing
    // is the failure mode this engine is built to avoid.
    service.upsert({
      id: "mem_scratch_old",
      content: "the migration checklist for the events bucket",
      memory_type: "WORKING",
      topic: "events bucket",
    });
    const muchLater = NOW + 365 * DAY;
    const { trace } = service.routeQuery("events bucket migration checklist", { topK: 5, now: muchLater });
    assert.ok(
      trace.ranked.some((entry) => entry.node.id === "mem_scratch_old"),
      "a year-old working note must still be retrievable when asked for by name",
    );
  });
});