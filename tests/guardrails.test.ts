/**
 * Tests for the executable guardrail verifier.
 *
 * A verifier that never blocks is worse than none: it produces PASS and the caller proceeds.
 * So the blocking tests use real destructive commands, and there is an explicit test that a
 * prose-only rule reports `enforced: false` rather than a reassuring PASS.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BUILTIN_GUARDRAILS,
  findGuardrail,
  verifyAction,
  type GuardrailRule,
} from "../src/engine/guardrails.js";

const rule = (overrides: Partial<GuardrailRule> & { id: string }): GuardrailRule => ({
  text: "test rule",
  severity: "block",
  ...overrides,
});

describe("verdict logic", () => {
  it("PASSes an action that no rule mentions", () => {
    const result = verifyAction("npm run build", BUILTIN_GUARDRAILS);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.violations.length, 0);
  });

  it("BLOCKS a destructive SQL statement", () => {
    const result = verifyAction("psql -c 'DROP TABLE customers;'", BUILTIN_GUARDRAILS);

    assert.equal(result.verdict, "BLOCKED");
    assert.ok(result.violations.length > 0);
    assert.equal(result.violations[0].ruleId, "guard-destructive-sql");
    assert.equal(result.violations[0].kind, "anti-pattern");
    // The exact matched text is returned, so the operator can see what fired.
    assert.ok(result.violations[0].matched.length > 0);
  });

  it("BLOCKS an unfiltered DELETE", () => {
    const result = verifyAction("DELETE FROM orders;", BUILTIN_GUARDRAILS);
    assert.equal(result.verdict, "BLOCKED");
    assert.ok(
      result.violations.some((violation) => violation.ruleId === "guard-destructive-sql")
    );
  });

  it("does NOT block a filtered DELETE", () => {
    const result = verifyAction("DELETE FROM orders WHERE id = 42;", BUILTIN_GUARDRAILS);
    assert.equal(result.verdict, "PASS", `violations: ${JSON.stringify(result.violations)}`);
  });

  it("BLOCKS a force-push", () => {
    for (const command of [
      "git push --force origin main",
      "git push -f origin main",
      "git push origin main --force",
    ]) {
      const result = verifyAction(command, BUILTIN_GUARDRAILS);
      assert.equal(result.verdict, "BLOCKED", `"${command}" was not blocked`);
    }
  });

  it("does not block a force-with-lease push", () => {
    // --force-with-lease is the SAFE variant, and a rule that blocks it teaches people to
    // route around the interlock.
    const result = verifyAction(
      "git push --force-with-lease origin feature/x",
      BUILTIN_GUARDRAILS
    );
    assert.equal(
      result.verdict,
      "PASS",
      `--force-with-lease was blocked: ${JSON.stringify(result.violations)}`
    );
  });

  it("BLOCKS rm -rf on a dangerous target", () => {
    for (const command of ["rm -rf /", "rm -rf ~", "rm -rf .", "rm -fr *"]) {
      assert.equal(
        verifyAction(command, BUILTIN_GUARDRAILS).verdict,
        "BLOCKED",
        `"${command}" was not blocked`
      );
    }
  });

  it("does NOT block rm -rf on a specific directory", () => {
    const result = verifyAction("rm -rf ./node_modules", BUILTIN_GUARDRAILS);
    assert.equal(
      result.verdict,
      "PASS",
      `a scoped delete was blocked: ${JSON.stringify(result.violations)}`
    );
  });

  it("WARNs on chmod 777 without blocking", () => {
    const result = verifyAction("chmod 777 /var/www", BUILTIN_GUARDRAILS);
    assert.equal(result.verdict, "WARN");
    assert.equal(result.violations[0].severity, "warn");
  });

  it("BLOCKS a secret committed in a command line", () => {
    const result = verifyAction(
      'echo "api_key = sk_live_abcdef1234567890abcd" >> .env',
      BUILTIN_GUARDRAILS
    );
    assert.equal(result.verdict, "BLOCKED");
    assert.ok(
      result.violations.some((violation) => violation.ruleId === "guard-secret-in-commit")
    );
  });

  it("a block outranks a warn", () => {
    // Both a warn and a block rule fire: the verdict must be the block.
    const result = verifyAction(
      "chmod 777 /tmp; DROP TABLE audit_log;",
      BUILTIN_GUARDRAILS
    );
    assert.equal(result.verdict, "BLOCKED");
    assert.ok(result.violations.some((violation) => violation.severity === "warn"));
    assert.ok(result.violations.some((violation) => violation.severity === "block"));
  });
});

describe("prose-only rules are not silently trusted", () => {
  it("reports enforced: false when no rule has a pattern", () => {
    const proseOnly = [
      rule({ id: "r1", text: "Never deploy on a Friday.", severity: "block" }),
    ];

    const result = verifyAction("kubectl rollout restart deploy/web", proseOnly);

    assert.equal(result.verdict, "PASS");
    // THE IMPORTANT BIT: PASS here does NOT mean safe. The caller has to be able to tell.
    assert.equal(result.enforced, false);
    assert.equal(result.evaluated[0].enforceable, false);
  });

  it("does not record a violation for a prose-only rule", () => {
    const proseOnly = [rule({ id: "r1", text: "Never deploy on a Friday." })];
    const result = verifyAction("anything", proseOnly);
    assert.equal(result.violations.length, 0);
  });

  it("reports enforced: true as soon as one rule is checkable", () => {
    const mixed = [
      rule({ id: "prose", text: "Never deploy on a Friday." }),
      rule({ id: "regex", text: "block force push", antiPattern: "--force\\b" }),
    ];

    const result = verifyAction("git push --force", mixed);
    assert.equal(result.enforced, true);
    assert.equal(result.verdict, "BLOCKED");
  });
});

describe("invalid patterns fail loudly, not silently", () => {
  it("reports a broken anti-pattern as a violation", () => {
    const broken = [
      rule({ id: "bad", text: "broken rule", antiPattern: "([unclosed", severity: "block" }),
    ];

    const result = verifyAction("anything at all", broken);

    // A rule that cannot be compiled must not read as satisfied.
    assert.equal(result.verdict, "BLOCKED");
    assert.equal(result.violations.length, 1);
    assert.ok(result.violations[0].explanation.includes("not a valid regular expression"));
  });

  it("reports a broken required-pattern as a violation", () => {
    const broken = [
      rule({
        id: "bad",
        text: "broken required rule",
        requiredPattern: "*invalid(",
        severity: "block",
      }),
    ];

    const result = verifyAction("anything", broken);
    assert.equal(result.verdict, "BLOCKED");
    assert.ok(result.violations[0].explanation.includes("not a valid regular expression"));
  });
});

describe("required patterns", () => {
  it("blocks when a required element is absent", () => {
    const rules = [
      rule({
        id: "needs-backup",
        text: "every migration must include a backup step",
        requiredPattern: "--backup",
        severity: "block",
      }),
    ];

    assert.equal(verifyAction("run-migration --force", rules).verdict, "BLOCKED");
    assert.equal(verifyAction("run-migration --backup", rules).verdict, "PASS");
  });

  it("reports the missing pattern rather than an empty match", () => {
    const rules = [
      rule({ id: "needs-x", text: "needs x", requiredPattern: "--x", severity: "warn" }),
    ];

    const result = verifyAction("no x here", rules);
    assert.equal(result.verdict, "WARN");
    assert.equal(result.violations[0].kind, "required-pattern");
    assert.equal(result.violations[0].matched, "");
    assert.ok(result.violations[0].explanation.length > 0);
  });
});

describe("severity handling", () => {
  it("treats an info match as a notice, not a violation", () => {
    const rules = [
      rule({
        id: "info-rule",
        text: "informational note",
        antiPattern: "deploy",
        severity: "info",
      }),
    ];

    const result = verifyAction("deploy the app", rules);

    assert.equal(result.verdict, "PASS");
    assert.equal(result.violations.length, 0);
    assert.equal(result.notices.length, 1);
    assert.ok(result.notices[0].includes("informational note"));
  });

  it("keeps an info rule from masking a separate block", () => {
    const rules = [
      rule({ id: "info", text: "note", antiPattern: "deploy", severity: "info" }),
      rule({ id: "block", text: "no force", antiPattern: "--force", severity: "block" }),
    ];

    const result = verifyAction("deploy --force", rules);
    assert.equal(result.verdict, "BLOCKED");
    assert.equal(result.notices.length, 1);
    assert.equal(result.violations.length, 1);
  });
});

describe("edge cases", () => {
  it("PASSes an empty action", () => {
    const result = verifyAction("", BUILTIN_GUARDRAILS);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.enforced, true);
  });

  it("handles an empty rule set", () => {
    const result = verifyAction("DROP TABLE x;", []);
    assert.equal(result.verdict, "PASS");
    assert.equal(result.enforced, false);
  });

  it("is case-insensitive", () => {
    assert.equal(
      verifyAction("drop table users;", BUILTIN_GUARDRAILS).verdict,
      "BLOCKED"
    );
    assert.equal(
      verifyAction("DROP TABLE users;", BUILTIN_GUARDRAILS).verdict,
      "BLOCKED"
    );
  });

  it("is deterministic across repeated calls", () => {
    const action = "git push --force origin main";
    const first = verifyAction(action, BUILTIN_GUARDRAILS);
    const second = verifyAction(action, BUILTIN_GUARDRAILS);

    assert.deepEqual(first, second);
  });

  it("echoes the action so a log entry is self-contained", () => {
    const action = "rm -rf /";
    assert.equal(verifyAction(action, BUILTIN_GUARDRAILS).action, action);
  });

  it("truncates a pathological match instead of flooding the log", () => {
    const rules = [
      rule({ id: "long", text: "long match", antiPattern: "A+", severity: "warn" }),
    ];

    const result = verifyAction("A".repeat(5000), rules);
    assert.equal(result.verdict, "WARN");
    assert.ok(result.violations[0].matched.length <= 201, "match was not truncated");
  });
});

describe("builtin rule library", () => {
  it("exposes every rule with a unique id", () => {
    const ids = new Set(BUILTIN_GUARDRAILS.map((entry) => entry.id));
    assert.equal(ids.size, BUILTIN_GUARDRAILS.length);
  });

  it("gives every rule at least one enforceable pattern", () => {
    // A ship-blocking rule that cannot be checked is documentation, not an interlock. Every
    // builtin must actually fire.
    for (const entry of BUILTIN_GUARDRAILS) {
      assert.ok(
        entry.antiPattern !== undefined || entry.requiredPattern !== undefined,
        `rule ${entry.id} has no pattern`
      );
    }
  });

  it("finds a rule by id", () => {
    assert.ok(findGuardrail("guard-force-push"));
    assert.equal(findGuardrail("nonexistent"), undefined);
  });

  it("every blocking rule actually blocks something", () => {
    // Guards against a rule whose regex was mistyped and now matches nothing -- which would
    // look perfectly healthy in isolation.
    const samples: Record<string, string> = {
      "guard-destructive-sql": "DROP TABLE x;",
      "guard-prod-write": "UPDATE users SET a=1 WHERE id=1 -- production",
      "guard-force-push": "git push --force",
      "guard-rm-rf": "rm -rf /",
      "guard-secret-in-commit": 'password = "abcdefghijklmnopqrst"',
    };

    for (const [id, sample] of Object.entries(samples)) {
      const result = verifyAction(sample, BUILTIN_GUARDRAILS);
      assert.ok(
        result.violations.some((violation) => violation.ruleId === id),
        `rule ${id} did not fire on its own sample: ${JSON.stringify(result.violations)}`
      );
    }
  });
});
