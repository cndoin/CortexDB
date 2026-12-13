/**
 * Retention policy (module 18).
 *
 * WHAT THIS GUARDS. A retention feature is the only part of this system that deletes data on its own schedule.
 * Every test here is about a way that goes wrong: a guardrail retired by age, an open fact archived as if it
 * were historical, a malformed rule silently dropped so data is kept when the operator thought it was deleted,
 * or a report that says "kept" without distinguishing "no rule matched" from "a rule protected it".
 *
 * The evaluator is pure -- no database, no writes, no clock beyond the `now` argument -- specifically so the
 * question "what WOULD this delete" can be asked without deleting it.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  RETAIN_ALL,
  evaluateRetention,
  parseRetentionPolicy,
  type RetentionPolicy,
} from "../src/storage/retention.js";
import { makeNode } from "../src/engine/node.js";
import { MemoryService } from "../src/storage/service.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const DAY = 86_400_000;
const NOW = Date.parse("2026-06-01T12:00:00.000Z");

describe("the default policy keeps everything", () => {
  it("makes no decisions when there are no rules", () => {
    // The safe default. A retention feature that ships enabled is one that eventually deletes something nobody
    // meant to lose, so an unconfigured deployment must do nothing at all.
    const nodes = [
      makeNode({ id: "mem_a", valid_to: "2020-01-01T00:00:00.000Z", alpha: 0.1 }),
      makeNode({ id: "mem_b" }),
    ];

    const report = evaluateRetention(nodes, RETAIN_ALL, NOW);
    assert.equal(report.decisions.length, 0);
    assert.equal(report.summary.keep, 2);
    assert.equal(report.summary.archive, 0);
    assert.equal(report.summary.erase, 0);
  });

  it("reports every fact as kept, with a reason", () => {
    // "Kept" must be distinguishable from "not considered". A report that silently omits facts gives an operator
    // no way to tell whether the policy looked at them.
    //
    // MEASURED, and it corrected my expectation: a default node has `valid_to: null`, so the PROTECTION guard
    // fires before the no-rule path and the reason is "validity is still open" rather than "no rule matched".
    // That ordering is the design -- protection is absolute and does not depend on any rule existing -- so both
    // reasons are asserted, each through the case that produces it.
    const open = evaluateRetention([makeNode({ id: "mem_open" })], RETAIN_ALL, NOW);
    assert.equal(open.kept.length, 1);
    assert.match(open.kept[0].reason, /validity is still open/);

    const closed = evaluateRetention(
      [makeNode({ id: "mem_closed", valid_to: "2025-01-01T00:00:00.000Z" })],
      RETAIN_ALL,
      NOW,
    );
    assert.equal(closed.kept.length, 1);
    assert.match(closed.kept[0].reason, /no retention rule matched/);
  });
});

describe("protected facts are never retired by age", () => {
  it("never archives a guardrail, however old", () => {
    // The failure that matters most. Archiving a standing instruction because it is old is silently withdrawing
    // a rule the user never withdrew -- the same failure the write path refuses when it rejects superseding a
    // guardrail, arriving by a different route.
    const policy: RetentionPolicy = {
      rules: [{ match: { validEndedBeforeMs: 0, inactiveForMs: 0 }, action: "erase", reason: "everything old" }],
    };
    const guardrail = makeNode({
      id: "rule_no_force_push",
      content: "never force-push to main",
      is_guardrail: true,
      valid_to: "2019-01-01T00:00:00.000Z",
      alpha: 0.01,
    });

    const report = evaluateRetention([guardrail], policy, NOW);
    assert.equal(report.decisions.length, 0, "a guardrail must never appear as a decision");
    assert.equal(report.kept.length, 1);
    assert.match(report.kept[0].reason, /standing instruction/);
  });

  it("never archives a fact whose validity is still open", () => {
    // An open interval is not historical. Archiving one would remove the fact from search while it is still the
    // current answer, which is the worst of both outcomes.
    const policy: RetentionPolicy = {
      rules: [{ match: { inactiveForMs: 0 }, action: "archive", reason: "idle" }],
    };
    const live = makeNode({ id: "mem_live", valid_to: null, last_activated_at: "2020-01-01T00:00:00.000Z" });

    const report = evaluateRetention([live], policy, NOW);
    assert.equal(report.decisions.length, 0);
    assert.match(report.kept[0].reason, /validity is still open/);
  });

  it("will archive a closed fact under the same rule", () => {
    // The control: a guard that protected everything would pass the two tests above and be useless.
    const policy: RetentionPolicy = {
      rules: [{ match: { inactiveForMs: 0 }, action: "archive", reason: "idle" }],
    };
    const historical = makeNode({
      id: "mem_old",
      valid_to: "2025-01-01T00:00:00.000Z",
      last_activated_at: "2020-01-01T00:00:00.000Z",
    });

    const report = evaluateRetention([historical], policy, NOW);
    assert.equal(report.decisions.length, 1);
    assert.equal(report.decisions[0].action, "archive");
  });
});

describe("rules match on the property they name", () => {
  it("requires the full idle window, not merely some idleness", () => {
    // A rule saying "idle for 30 days" that fires at 29 must not fire at 29. Boundary tests are where off-by-one
    // bugs in duration arithmetic live.
    const policy: RetentionPolicy = {
      rules: [{ match: { inactiveForMs: 30 * DAY }, action: "archive", reason: "idle 30d" }],
    };
    const justUnder = makeNode({
      id: "mem_29d",
      valid_to: "2025-01-01T00:00:00.000Z",
      last_activated_at: new Date(NOW - 29 * DAY).toISOString(),
    });
    const justOver = makeNode({
      id: "mem_31d",
      valid_to: "2025-01-01T00:00:00.000Z",
      last_activated_at: new Date(NOW - 31 * DAY).toISOString(),
    });

    const report = evaluateRetention([justUnder, justOver], policy, NOW);
    assert.deepEqual(report.decisions.map((d) => d.id), ["mem_31d"]);
  });

  it("carries the measured age into the evidence", () => {
    // A report that says "archived: idle" without the number cannot be checked. The evidence must let an operator
    // recompute the decision from the report alone.
    const policy: RetentionPolicy = {
      rules: [{ match: { inactiveForMs: DAY }, action: "archive", reason: "idle 1d" }],
    };
    const node = makeNode({
      id: "mem_x",
      valid_to: "2025-01-01T00:00:00.000Z",
      last_activated_at: new Date(NOW - 5 * DAY).toISOString(),
    });

    const report = evaluateRetention([node], policy, NOW);
    assert.equal(report.decisions[0].evidence.idle_ms, 5 * DAY);
    assert.equal(report.decisions[0].evidence.alpha, 0.6);
  });

  it("honours a topic restriction", () => {
    const policy: RetentionPolicy = {
      rules: [{ match: { validEndedBeforeMs: 0, topic: "scratch" }, action: "archive", reason: "scratch topic" }],
    };
    const scratch = makeNode({ id: "mem_s", valid_to: "2025-01-01T00:00:00.000Z", topic: "scratch" });
    const billing = makeNode({ id: "mem_b", valid_to: "2025-01-01T00:00:00.000Z", topic: "billing" });

    const report = evaluateRetention([scratch, billing], policy, NOW);
    assert.deepEqual(report.decisions.map((d) => d.id), ["mem_s"]);
  });

  it("applies the first matching rule, so ordering is the operator's answer", () => {
    // Two rules can both match one fact. The first is what the operator meant by putting it first, and a policy
    // engine that picked differently -- or applied both -- would delete data under a rule that was meant to be
    // the fallback.
    const policy: RetentionPolicy = {
      rules: [
        { match: { validEndedBeforeMs: 0 }, action: "archive", reason: "archive first" },
        { match: { validEndedBeforeMs: 0 }, action: "erase", reason: "erase second" },
      ],
    };
    const node = makeNode({ id: "mem_a", valid_to: "2025-01-01T00:00:00.000Z" });

    const report = evaluateRetention([node], policy, NOW);
    assert.equal(report.decisions.length, 1, "one fact must produce one decision, not one per matching rule");
    assert.equal(report.decisions[0].action, "archive");
    assert.match(report.decisions[0].reason, /archive first/);
  });
});

describe("parsing refuses rather than dropping a rule", () => {
  it("reads an idle-archive rule", () => {
    const policy = parseRetentionPolicy("archive-idle:2592000000");
    assert.equal(policy.rules.length, 1);
    assert.equal(policy.rules[0].action, "archive");
    assert.equal(policy.rules[0].match.inactiveForMs, 2_592_000_000);
  });

  it("reads an erase-old rule", () => {
    const policy = parseRetentionPolicy("erase-old:31536000000/erase");
    assert.equal(policy.rules[0].action, "erase");
    assert.equal(policy.rules[0].match.validEndedBeforeMs, 31_536_000_000);
  });

  it("reads a topic restriction", () => {
    const policy = parseRetentionPolicy("erase-old:86400000/erase/scratch");
    assert.equal(policy.rules[0].match.topic, "scratch");
    assert.match(policy.rules[0].reason, /topic scratch/);
  });

  it("returns the retain-all policy for an empty or absent spec", () => {
    assert.equal(parseRetentionPolicy(undefined).rules.length, 0);
    assert.equal(parseRetentionPolicy("").rules.length, 0);
    assert.equal(parseRetentionPolicy("   ").rules.length, 0);
    // And a spec of only commas must not produce a rule that matches nothing observable.
    assert.equal(parseRetentionPolicy(",,").rules.length, 0);
  });

  it("REFUSES an unknown kind rather than ignoring it", () => {
    // The failure this prevents is asymmetric and severe: a silently dropped rule means data is KEPT when the
    // operator believed it was being deleted. Keeping data is the safe direction, but the operator's belief is
    // now wrong, and that is the part that must not happen silently.
    assert.throws(() => parseRetentionPolicy("delete-everything:1000"), /not one of archive-idle, erase-old, erase-faint/);
  });

  it("refuses a missing duration", () => {
    assert.throws(() => parseRetentionPolicy("archive-idle"), /must be <kind>:<milliseconds>/);
  });

  it("refuses a non-numeric or negative duration", () => {
    assert.throws(() => parseRetentionPolicy("archive-idle:soon"), /non-numeric/);
    for (const spec of ["archive-idle:", "erase-old: /erase", "erase-old:1:20", "erase-old:1/erase/", "archive-idle:0/archive/team/a"]) {
      assert.throws(() => parseRetentionPolicy(spec), /retention rule/);
    }
    assert.throws(() => parseRetentionPolicy("archive-idle:-5"), /non-numeric or negative/);
  });

  it("refuses an unknown action", () => {
    assert.throws(() => parseRetentionPolicy("erase-old:1000/destroy"), /must be archive or erase/);
  });

  it("parses multiple rules in order", () => {
    const policy = parseRetentionPolicy("archive-idle:2592000000,erase-old:31536000000/erase");
    assert.equal(policy.rules.length, 2);
    assert.equal(policy.rules[0].action, "archive");
    assert.equal(policy.rules[1].action, "erase");
  });
});

describe("the report is what an operator reads before approving", () => {
  it("summarises counts that add up", () => {
    // If the summary did not reconcile with the decision list, an operator approving "archive 3" would not know
    // whether three facts or three rules were involved.
    const policy: RetentionPolicy = {
      rules: [{ match: { validEndedBeforeMs: DAY }, action: "archive", reason: "old" }],
    };
    const nodes = [
      makeNode({ id: "a", valid_to: "2020-01-01T00:00:00.000Z" }),
      makeNode({ id: "b", valid_to: "2020-01-01T00:00:00.000Z" }),
      makeNode({ id: "c", valid_to: null }),
      makeNode({ id: "d", is_guardrail: true, valid_to: "2020-01-01T00:00:00.000Z" }),
    ];

    const report = evaluateRetention(nodes, policy, NOW);
    assert.equal(report.summary.archive, 2);
    assert.equal(report.summary.keep, 2);
    assert.equal(
      report.summary.archive + report.summary.erase + report.summary.keep,
      nodes.length,
      "every fact must be accounted for exactly once",
    );
    assert.equal(report.now, NOW);
  });

  it("never recommends erasure without an erase rule", () => {
    // The asymmetry that must hold structurally, not by convention: a misconfigured archive rule must never
    // escalate to erasure. Archive is recoverable; erasure is not.
    const policy: RetentionPolicy = {
      rules: [{ match: { validEndedBeforeMs: 0, inactiveForMs: 0 }, action: "archive", reason: "very old" }],
    };
    const nodes = [
      makeNode({ id: "a", valid_to: "1999-01-01T00:00:00.000Z", last_activated_at: "1999-01-01T00:00:00.000Z" }),
    ];

    const report = evaluateRetention(nodes, policy, NOW);
    assert.equal(report.summary.erase, 0);
    assert.equal(report.decisions[0].action, "archive");
  });
});

describe("planning against a live store", () => {
  it("evaluates the real node set and changes nothing", () => {
    // The integration this module exists for. A pure evaluator tested only against hand-built nodes would not
    // catch the case where the service hands it rows in a shape it does not expect -- and the first thing that
    // must hold is that planning does not mutate.
    const dir = mkdtempSync(join(tmpdir(), "cortexdb-retention-"));
    const service = new MemoryService({ dbPath: join(dir, "r.db") });
    try {
      service.refresh(NOW);
      const live = service.upsert({ id: "mem_live", content: "the billing timeout is ninety seconds" });
      const old = service.upsert({
        id: "mem_old",
        content: "the retired cache policy",
        valid_from: "2024-01-01T00:00:00.000Z",
        valid_to: "2024-06-01T00:00:00.000Z",
      });
      service.upsert({
        id: "mem_rule",
        content: "never force-push to main",
        is_guardrail: true,
        valid_from: "2024-01-01T00:00:00.000Z",
      });

      const before = service.allNodesAsNodes().length;
      const policy = parseRetentionPolicy("erase-old:31536000000/erase");
      const plan = service.planRetention(policy, { now: NOW });

      assert.equal(service.allNodesAsNodes().length, before, "planning must not change the store");
      assert.ok(
        plan.decisions.some((decision) => decision.id === old.node.id),
        `the closed 2024 fact should be planned for erasure; got: ${plan.decisions.map((d) => d.id).join(",") || "nothing"}`,
      );
      assert.equal(
        plan.decisions.some((decision) => decision.id === live.node.id),
        false,
        "an open fact must never be planned for erasure",
      );
      assert.equal(
        plan.decisions.some((decision) => decision.id === "mem_rule"),
        false,
        "a guardrail must never be planned for erasure",
      );
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the default policy inert against a real store", () => {
    // The safe default proven end to end, not only on synthetic nodes.
    const dir = mkdtempSync(join(tmpdir(), "cortexdb-retention-default-"));
    const service = new MemoryService({ dbPath: join(dir, "r.db") });
    try {
      service.refresh(NOW);
      // valid_from must precede valid_to; the write path refuses the inverse, which is correct and is what my
      // first version of this test tripped over.
      service.upsert({
        id: "mem_a",
        content: "a historical fact",
        valid_from: "2019-01-01T00:00:00.000Z",
        valid_to: "2020-01-01T00:00:00.000Z",
      });
      const plan = service.planRetention(parseRetentionPolicy(undefined), { now: NOW });
      assert.equal(plan.decisions.length, 0);
      assert.equal(plan.summary.keep, 1);
    } finally {
      service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});