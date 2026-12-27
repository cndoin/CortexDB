/**
 * CortexGuard policy tests (module 14).
 *
 * The properties under test are about the DECISION PROCEDURE, not about retrieval:
 *
 *   PRECEDENCE      a block beats an undecidable beats a confirm beats an allow, regardless of rule order.
 *   SCOPE           an unset dimension matches everything, and a scoped rule cannot be assumed to apply to
 *                   a request that never named the dimension.
 *   HONESTY         a rule that cannot be evaluated makes the verdict UNDECIDED, never ALLOW -- but only
 *                   when that rule could have prevented the action.
 *   BINDING         a confirmation token is bound to the exact action, principal, project and environment.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  actionDigest,
  evaluatePolicy,
  policyPreamble,
  rulesFromMemories,
  scopeMatches,
  type PolicyRule,
} from "../src/engine/policy.js";
import { makeNode } from "../src/engine/node.js";
import { MANAGED_POLICY_TOPIC, managedPolicyContent, managedScope, readManagedPolicy } from "../src/engine/managed-policy.js";

const NOW = Date.parse("2026-03-01T00:00:00Z");

const rule = (overrides: Partial<PolicyRule> & { id: string; text: string }): PolicyRule => ({
  severity: "block",
  effect: "block",
  ...overrides,
});

describe("scope matching", () => {
  it("matches everything when the rule declares no scope", () => {
    assert.equal(scopeMatches(undefined, { action: "deploy", now: NOW }).matches, true);
  });

  it("matches across every dimension when the request names them all", () => {
    const scope = { environments: ["production"], projects: ["billing"], actions: ["deploy"] };
    const result = scopeMatches(scope, {
      action: "deploy the billing service",
      environment: "production",
      project: "billing",
      now: NOW,
    });
    assert.equal(result.matches, true);
  });

  it("does not match when the environment differs", () => {
    const result = scopeMatches({ environments: ["production"] }, { action: "deploy", environment: "staging", now: NOW });
    assert.equal(result.matches, false);
    assert.match(result.reason, /not in the rule's scope/);
  });

  it("matches an action verb as a whole word, not as a substring", () => {
    // A rule scoped to "drop" must not fire on "dropdown".
    const scope = { actions: ["drop"] };
    assert.equal(scopeMatches(scope, { action: "drop the table", now: NOW }).matches, true);
    assert.equal(scopeMatches(scope, { action: "open the dropdown", now: NOW }).matches, false);
  });

  it("refuses to decide a scoped rule when the request omitted the dimension", () => {
    const result = scopeMatches({ environments: ["production"] }, { action: "deploy", now: NOW });
    assert.equal(result.matches, false);
    assert.match(result.reason, /did not name one/);
  });
});

describe("verdict precedence", () => {
  const blockRule = rule({
    id: "block",
    text: "never drop a table",
    antiPattern: "\\bDROP\\s+TABLE\\b",
    scope: { environments: ["production"] },
  });

  it("denies when a block rule fires, whatever else applies", () => {
    const decision = evaluatePolicy(
      { action: "DROP TABLE users", environment: "production", now: NOW },
      [blockRule, rule({ id: "confirm", text: "needs eyes", effect: "confirm", antiPattern: "DROP" })],
    );
    assert.equal(decision.verdict, "DENY");
    assert.equal(decision.fired[0].id, "block");
  });

  it("is independent of rule order", () => {
    const other = rule({ id: "confirm", text: "needs eyes", effect: "confirm", antiPattern: "DROP", severity: "warn" });
    const forward = evaluatePolicy({ action: "DROP TABLE users", environment: "production", now: NOW }, [blockRule, other]);
    const reverse = evaluatePolicy({ action: "DROP TABLE users", environment: "production", now: NOW }, [other, blockRule]);
    assert.equal(forward.verdict, reverse.verdict);
    assert.equal(forward.verdict, "DENY");
  });

  it("requires confirmation when only a confirm rule fires", () => {
    const decision = evaluatePolicy(
      { action: "deploy billing", environment: "production", now: NOW },
      [rule({ id: "confirm", text: "deploying needs a second pair of eyes", effect: "confirm", antiPattern: "\\bdeploy\\b", severity: "warn" })],
    );
    assert.equal(decision.verdict, "REQUIRE_CONFIRMATION");
    assert.ok(decision.confirmation?.token);
  });

  it("does not let a warn rule change the verdict", () => {
    // Severity `warn`, not `info`: verifyAction only reports a match at warn or above, which is correct --
    // an informational match is not a finding. The effect here is what must not escalate the verdict.
    const decision = evaluatePolicy(
      { action: "rotate the credentials", now: NOW },
      [rule({ id: "warn", text: "prefer a maintenance window", effect: "warn", antiPattern: "rotate", severity: "warn" })],
    );
    assert.equal(decision.verdict, "ALLOW");
    assert.equal(decision.fired.length, 1, "a fired warn rule is still reported");
  });

  it("reports an informational match only through the evaluated list", () => {
    // An `info` rule is not a violation and must not appear in `fired`; the caller can still see that the
    // rule applied by looking at `applicable`.
    const decision = evaluatePolicy(
      { action: "rotate the credentials", now: NOW },
      [rule({ id: "info", text: "note the rotation date", effect: "warn", antiPattern: "rotate", severity: "info" })],
    );
    assert.equal(decision.verdict, "ALLOW");
    assert.equal(decision.fired.length, 0);
    assert.equal(decision.applicable.length, 1);
  });

  it("allows when no rule applies at all", () => {
    const decision = evaluatePolicy({ action: "read a file", now: NOW }, [blockRule]);
    assert.equal(decision.verdict, "ALLOW");
    assert.equal(decision.evaluated, false);
    assert.match(decision.summary, /no rule applies/);
  });
});

describe("undecidable rules", () => {
  it("reports UNDECIDED when a prose block rule could have prevented the action", () => {
    // The dangerous default is to treat an unevaluable rule as satisfied: that is a policy engine
    // reporting safety it never checked.
    const decision = evaluatePolicy(
      { action: "deploy billing", now: NOW },
      [rule({ id: "prose", text: "take great care in production" })],
    );
    assert.equal(decision.verdict, "UNDECIDED");
    assert.match(decision.summary, /could not be evaluated mechanically/);
  });

  it("does NOT report UNDECIDED for a prose warn rule", () => {
    // A vague informational rule must not poison every verdict in the system. A verdict that is always
    // UNDECIDED carries no information.
    const decision = evaluatePolicy(
      { action: "deploy billing", now: NOW },
      [rule({ id: "prose", text: "prefer a maintenance window", effect: "warn", severity: "info" })],
    );
    assert.equal(decision.verdict, "ALLOW");
  });

  it("reports UNDECIDED for a prose confirm rule, because confirmation could have been withheld", () => {
    const decision = evaluatePolicy(
      { action: "deploy billing", now: NOW },
      [rule({ id: "prose", text: "deploying should be reviewed", effect: "confirm", severity: "warn" })],
    );
    assert.equal(decision.verdict, "UNDECIDED");
  });

  it("does not issue a confirmation token while another potentially blocking policy is unevaluated", () => {
    const request = { action: "deploy billing", now: NOW };
    const confirm = rule({ id: "confirm", text: "review deploy", severity: "warn", effect: "confirm", antiPattern: "deploy" });
    const prose = rule({ id: "prose", text: "never deploy without legal approval", effect: "block" });
    const corrupt = rulesFromMemories([makeNode({
      id: "corrupt", content: "invalid managed policy text", topic: MANAGED_POLICY_TOPIC,
      is_guardrail: true, valid_from: "2026-01-01T00:00:00Z",
    })], NOW);
    assert.equal(corrupt.length, 1);
    for (const unchecked of [prose, { ...prose, effect: "confirm" as const }, corrupt[0]]) {
      for (const policies of [[unchecked, confirm], [confirm, unchecked]]) {
        const result = evaluatePolicy(request, policies);
        assert.equal(result.verdict, "UNDECIDED");
        assert.equal(result.confirmation, undefined);
        assert.match(result.summary, new RegExp(unchecked.id));
        assert.equal(result.fired.some(fired => fired.id === confirm.id), true);
      }
    }
    const advisory = evaluatePolicy(request, [confirm, { ...prose, effect: "warn", severity: "info" }]);
    assert.equal(advisory.verdict, "REQUIRE_CONFIRMATION");
    assert.ok(advisory.confirmation);
  });

  it("reports only mechanical evaluation, not prose advisory review", () => {
    const result = evaluatePolicy({ action: "deploy", now: NOW }, [
      rule({ id: "warn", text: "prefer a maintenance window", effect: "warn", severity: "info" }),
    ]);
    assert.equal(result.verdict, "ALLOW");
    assert.equal(result.evaluated, false);
    assert.match(result.summary, /no applicable rule is mechanically enforceable/);
  });

  it("prefers a fired block rule over an undecidable one", () => {
    const decision = evaluatePolicy(
      { action: "DROP TABLE users", now: NOW },
      [
        rule({ id: "block", text: "never drop", antiPattern: "\\bDROP\\b" }),
        rule({ id: "prose", text: "be careful out there" }),
      ],
    );
    assert.equal(decision.verdict, "DENY");
  });
});

describe("confirmation binding", () => {
  const confirmRule = rule({
    id: "confirm",
    text: "deploying needs sign-off",
    effect: "confirm",
    antiPattern: "\\bdeploy\\b",
    severity: "warn",
  });

  it("binds the token to the exact action, principal, project and environment", () => {
    const staging = evaluatePolicy(
      { action: "deploy billing", environment: "staging", project: "billing", principal: "agent-1", now: NOW },
      [confirmRule],
    );
    const production = evaluatePolicy(
      { action: "deploy billing", environment: "production", project: "billing", principal: "agent-1", now: NOW },
      [confirmRule],
    );
    assert.notEqual(staging.confirmation!.actionDigest, production.confirmation!.actionDigest);
  });

  it("produces the same digest for the same request", () => {
    const request = { action: "deploy billing", environment: "staging", now: NOW };
    assert.equal(actionDigest(request), actionDigest({ ...request, now: NOW + 1000 }));
  });

  it("keeps field boundaries and distinguishes absent principals from explicit values", () => {
    const request = { action: "deploy", now: NOW };
    assert.notEqual(actionDigest(request), actionDigest({ ...request, principal: "" }));
    assert.notEqual(actionDigest({ ...request, project: "a\0b", environment: "c" }),
      actionDigest({ ...request, project: "a", environment: "b\0c" }));
  });

  it("expires the token", () => {
    const decision = evaluatePolicy(
      { action: "deploy billing", environment: "staging", now: NOW },
      [confirmRule],
      { confirmationTtlMs: 60_000 },
    );
    assert.equal(Date.parse(decision.confirmation!.expiresAt), NOW + 60_000);
  });
});

describe("principal scoping", () => {
  it("skips a rule written for another principal and says why", () => {
    const decision = evaluatePolicy(
      { action: "DROP TABLE users", principal: "agent-2", now: NOW },
      [rule({ id: "for-agent-1", text: "never drop", antiPattern: "\\bDROP\\b", appliesTo: ["agent-1"] })],
    );
    assert.equal(decision.verdict, "ALLOW");
    assert.match(decision.skipped[0].reason, /does not apply to principal/);
  });

  it("refuses to assume a principal-scoped rule applies when no principal was given", () => {
    const decision = evaluatePolicy(
      { action: "DROP TABLE users", now: NOW },
      [rule({ id: "for-agent-1", text: "never drop", antiPattern: "\\bDROP\\b", appliesTo: ["agent-1"] })],
    );
    // Not ALLOW and not DENY: the engine cannot tell whether the rule binds this caller.
    assert.match(decision.skipped[0].reason, /did not identify one/);
  });
});

describe("rules from memory", () => {
  const memory = (id: string, content: string, extra: Record<string, unknown> = {}) =>
    makeNode({
      id,
      content,
      is_guardrail: true,
      topic: "ops",
      valid_from: "2026-01-01T00:00:00.000Z",
      ...extra,
    });

  it("extracts a fenced pattern from the prose", () => {
    const rules = rulesFromMemories([memory("g1", "never drop a production table forbid: /\\bDROP\\s+TABLE\\b/")], NOW);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].antiPattern, "\\bDROP\\s+TABLE\\b");
    assert.equal(rules[0].effect, "block");
  });

  it("reads the effect from the prose", () => {
    assert.equal(rulesFromMemories([memory("a", "confirm before rotating keys")], NOW)[0].effect, "confirm");
    assert.equal(rulesFromMemories([memory("b", "prefer a maintenance window")], NOW)[0].effect, "warn");
    assert.equal(rulesFromMemories([memory("c", "never deploy on a friday")], NOW)[0].effect, "block");
  });

  it("preserves the Inspector scope when evaluating a stored policy", () => {
    const content = managedPolicyContent({
      effect: "block", match: "forbid", phrase: "example-prod",
      description: "Restrict deploys to the right target.",
      scope: { projects: ["billing"], environments: ["production"], actions: ["deploy"] },
      appliesTo: ["release-agent"],
    });
    const policies = rulesFromMemories([memory("g", content, { topic: MANAGED_POLICY_TOPIC })], NOW);
    const request = { action: "deploy example-prod", now: NOW, project: "billing", environment: "production", principal: "release-agent" };
    assert.equal(evaluatePolicy(request, policies).verdict, "DENY");
    assert.equal(evaluatePolicy({ ...request, environment: "staging" }, policies).fired.length, 0);
    assert.equal(evaluatePolicy({ ...request, principal: "reviewer" }, policies).fired.length, 0);
  });

  it("treats corrupt managed scopes as undecidable and never interprets the description as a rule", () => {
    const content = managedPolicyContent({
      effect: "warn", match: "forbid", phrase: "example", description: "forbid: /deploy/",
    });
    for (const scope of ["{", "null", "[]", "true", '{"project":"a"}', '{"scope":null}', '{"appliesTo":42}']) {
      const invalid = content + "\nscope: " + scope;
      assert.equal(readManagedPolicy(invalid), null);
      const rules = rulesFromMemories([memory("g", invalid, { topic: MANAGED_POLICY_TOPIC })], NOW);
      assert.equal(evaluatePolicy({ action: "deploy", now: NOW }, rules).verdict, "UNDECIDED");
    }
  });

  it("validates Inspector scope lists and preserves literal punctuation through storage", () => {
    assert.deepEqual(managedScope({ projects: [] }, []), {});
    assert.deepEqual(managedScope(undefined, [" alice ", "alice"]), { appliesTo: ["alice"] });
    for (const value of [null, [], "project"]) assert.throws(() => managedScope(value, undefined), /object/);
    assert.throws(() => managedScope({ project: "billing" }, undefined), /Unknown/);
    for (const value of ["deploy", ["bad verb"], [false], Array(21).fill("read")]) {
      assert.throws(() => managedScope({ actions: value }, undefined), /action/);
    }
    const content = managedPolicyContent({
      effect: "confirm", match: "require", phrase: "v1.2", description: "Check version",
    });
    const rules = rulesFromMemories([memory("g", content, { topic: MANAGED_POLICY_TOPIC })], NOW);
    assert.equal(evaluatePolicy({ action: "deploy v1x2", now: NOW }, rules).verdict, "REQUIRE_CONFIRMATION");
    assert.equal(evaluatePolicy({ action: "deploy v1.2", now: NOW }, rules).verdict, "ALLOW");
  });

  it("skips an expired rule, because an expired rule protects nothing", () => {
    const rules = rulesFromMemories([memory("g", "never drop a table", { valid_to: "2026-02-01T00:00:00.000Z" })], NOW);
    assert.equal(rules.length, 0);
  });

  it("skips an invalidated rule", () => {
    const rules = rulesFromMemories(
      [memory("g", "never drop a table", { invalidated_at: "2026-02-01T00:00:00.000Z" })],
      NOW,
    );
    assert.equal(rules.length, 0);
  });

  it("skips a rule that is not yet in force", () => {
    const rules = rulesFromMemories([memory("g", "never drop a table", { valid_from: "2030-01-01T00:00:00.000Z" })], NOW);
    assert.equal(rules.length, 0);
  });

  it("keeps a prose-only rule so it can be reported as UNDECIDED rather than dropped", () => {
    const rules = rulesFromMemories([memory("g", "be careful with production credentials")], NOW);
    assert.equal(rules.length, 1);
    assert.equal(rules[0].antiPattern, undefined);
    const decision = evaluatePolicy({ action: "rotate production credentials", now: NOW }, rules);
    assert.equal(decision.verdict, "UNDECIDED");
  });
});

describe("policy preamble for the context budget", () => {
  it("lists prohibitions and confirmations, independent of any retrieval", () => {
    const rules: PolicyRule[] = [
      rule({ id: "a", text: "never drop a table" }),
      rule({ id: "b", text: "deploying needs sign-off", effect: "confirm", severity: "warn" }),
      rule({ id: "c", text: "prefer a window", effect: "warn", severity: "info" }),
    ];
    const preamble = policyPreamble(rules, NOW);
    assert.equal(preamble.length, 2, "a warn rule is not a policy statement the model must be shown");
    assert.ok(preamble.some((line) => line.startsWith("[prohibited]")));
    assert.ok(preamble.some((line) => line.startsWith("[needs confirmation]")));
  });

  it("is sorted and deterministic", () => {
    const rules: PolicyRule[] = [
      rule({ id: "b", text: "second" }),
      rule({ id: "a", text: "first" }),
    ];
    assert.deepEqual(policyPreamble(rules, NOW), policyPreamble([...rules].reverse(), NOW));
  });
});

describe("omitted scopes never bypass a potentially blocking rule",()=>{
  const scoped=rule({id:"prod",text:"restrict production",scope:{environments:["production"],projects:["billing"],actions:["deploy"]},
    antiPattern:"production",effect:"block"});
  it("returns UNDECIDED instead of ALLOW if requested scope is missing and the action matches",()=>{
    const result=evaluatePolicy({action:"deploy production",now:NOW},[scoped]);
    assert.equal(result.verdict,"UNDECIDED");
    assert.match(result.summary,/Missing scope information/);
    assert.equal(result.fired.length,0);
    assert.equal(evaluatePolicy({action:"deploy production",now:NOW,environment:"",project:"billing"},[scoped]).verdict,"UNDECIDED");
  });
  it("allows mechanically unrelated or explicitly out-of-scope actions",()=>{
    assert.equal(evaluatePolicy({action:"deploy staging",now:NOW},[scoped]).verdict,"ALLOW");
    assert.equal(evaluatePolicy({action:"deploy production",project:"other",now:NOW},[scoped]).verdict,"ALLOW");
    assert.equal(evaluatePolicy({action:"inspect production",now:NOW},[scoped]).verdict,"ALLOW");
    assert.equal(evaluatePolicy({action:"deploy production",now:NOW},[{...scoped,effect:"warn"}]).verdict,"ALLOW");
  });
  it("missing principal cannot be bypassed by a confirmation token",()=>{
    const principal=rule({id:"principal",text:"owner only",appliesTo:["owner"],antiPattern:"deploy",effect:"block"});
    const confirm=rule({id:"other",text:"confirm deploy",antiPattern:"deploy",effect:"confirm"});
    const result=evaluatePolicy({action:"deploy",now:NOW},[principal,confirm]);
    assert.equal(result.verdict,"UNDECIDED");
    assert.equal(result.confirmation,undefined);
    assert.equal(evaluatePolicy({action:"deploy",now:NOW},[principal,{...confirm,effect:"block"}]).verdict,"DENY");
    assert.equal(evaluatePolicy({action:"deploy",now:NOW,principal:"operator"},[principal,confirm]).verdict,"REQUIRE_CONFIRMATION");
  });
});
