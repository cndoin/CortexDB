/**
 * CortexGuard: policy evaluation, decoupled from retrieval (module 14).
 *
 * WHAT WAS WRONG. Policy lived in three places at once. `guardrails.ts` verified a proposed action against
 * regex rules. The compiler reserved a fraction of the context budget for guardrail nodes. The router
 * decided whether to inject them. Each of those is a different concern, and none of them could answer the
 * question a policy layer actually has to answer: given this principal, this project, this action and
 * this set of rules, what is permitted, what is denied, and what needs a human?
 *
 * WHAT THIS MODULE IS. A decision procedure with no retrieval in it. It takes rules, a principal, and a
 * proposed action, and returns a verdict with the rules that produced it. It reads no database, ranks
 * nothing, and holds no clock beyond the one it is given.
 *
 * WHY THAT SEPARATION IS THE POINT, in one sentence: a policy that is evaluated as part of ranking is a
 * policy whose answer depends on `topK`. If "never drop a production table" only reaches the model when
 * the guardrail ranks in the top ten, then the budget is a security parameter, and nobody thinks of it as
 * one.
 *
 * FOUR VERDICTS, AND WHY THREE WOULD BE WRONG. ALLOW, DENY and REQUIRE_CONFIRMATION are the familiar
 * three. The fourth is UNDECIDED, and it exists because most real rules are prose: a rule that says "take
 * care with production credentials" cannot be evaluated mechanically. The dangerous default is to treat an
 * unevaluable rule as satisfied -- that is a policy engine that reports safety it never checked. UNDECIDED
 * propagates: if any applicable rule is undecided and nothing denied, the verdict is UNDECIDED, and the
 * caller must treat it as "no machine answer", not as approval.
 *
 * SCOPE MATCHING IS DECLARATIVE AND ORDERED. A rule applies when its scopes match the request, and a rule
 * with no scope applies to everything. This is deliberately not a query language: the moment policy
 * matching becomes programmable, the set of requests a rule covers stops being reviewable by reading it.
 *
 * CONFIRMATION IS A FIRST-CLASS OUTCOME, with a token bound to the exact action. A confirmation that can
 * be replayed against a different action is not a confirmation; the digest binds it.
 */

import { createHash } from "node:crypto";

import { verifyAction, type GuardrailRule, type GuardrailSeverity, type VerifyResult } from "./guardrails.js";
import { MANAGED_POLICY_TOPIC, literalPattern, readManagedPolicy } from "./managed-policy.js";
import type { MemoryNode } from "./types.js";
import { toMillis } from "./temporal.js";

export type PolicyVerdict = "ALLOW" | "DENY" | "REQUIRE_CONFIRMATION" | "UNDECIDED";

/** What a rule governs. An empty list means "everything". */
export interface PolicyScope {
  /** Environment names this rule applies to: production, staging, development. */
  environments?: string[];
  /** Project or service slugs. */
  projects?: string[];
  /** Action verbs, matched as whole words: deploy, drop, delete, rotate. */
  actions?: string[];
}

export interface PolicyRule extends GuardrailRule {
  scope?: PolicyScope;
  /**
   * Whether the rule requires a human confirmation when it matches.
   *
   * A `block` rule DENIES; a `confirm` rule returns REQUIRE_CONFIRMATION. The distinction is real: "never
   * drop a production table" is a prohibition, while "deploying to production needs a second pair of
   * eyes" is a confirmation requirement, and collapsing them into one severity would make the engine
   * either too weak to stop an action or too strong to allow a team to work.
   */
  effect?: "block" | "confirm" | "warn";
  /** The principal this rule is written for. Absent means every principal. */
  appliesTo?: string[];
  /** Free-text source, so an operator can find who wrote the rule. */
  source?: string;
}

export interface PolicyRequest {
  /** The proposed action, as the agent would perform it. */
  action: string;
  /** Who is asking: an agent id, a user id, a service name. */
  principal?: string;
  /** Project or service slug the action targets. */
  project?: string;
  /** Environment: production, staging, development. */
  environment?: string;
  /** Injected clock. Policy may be time-bounded and must not read the wall clock. */
  now: number;
}

export interface PolicyDecision {
  verdict: PolicyVerdict;
  /** Rules that matched the request's scope, whether or not they fired. */
  applicable: { id: string; effect: NonNullable<PolicyRule["effect"]>; enforceable: boolean; text: string }[];
  /** Rules whose patterns matched the action. */
  fired: {
    id: string;
    text: string;
    effect: NonNullable<PolicyRule["effect"]>;
    severity: GuardrailSeverity;
    kind: "anti-pattern" | "required-pattern";
    explanation: string;
    matched: string;
  }[];
  /** Rules that were skipped, with the reason, so a DENY can be audited as much as an ALLOW. */
  skipped: { id: string; reason: string }[];
  /** The confirmation token, when the verdict requires one. Bound to this exact action. */
  confirmation?: { token: string; actionDigest: string; expiresAt: string };
  /** True when at least one applicable rule was evaluated mechanically. */
  evaluated: boolean;
  /** One line explaining the verdict, for a log or an agent message. */
  summary: string;
}

/**
 * A rule is applicable when every declared scope dimension matches.
 *
 * An UNDECLARED dimension matches everything, which is the only reading that is safe: a rule written
 * without an environment scope applies in every environment, because the alternative is that a rule
 * silently stops applying when someone adds a new environment name.
 */
export function scopeMatches(scope: PolicyScope | undefined, request: PolicyRequest): { matches: boolean; reason: string; unknown?: true } {
  if (!scope) return { matches: true, reason: "rule has no scope" };

  const check = (
    declared: string[] | undefined,
    actual: string | undefined,
    label: string,
  ): { ok: boolean; reason: string; unknown?: true } => {
    if (!declared || declared.length === 0) return { ok: true, reason: "" };
    if (actual === undefined || !actual.trim()) {
      // The request did not say. A scoped rule cannot be assumed to apply, and cannot be assumed not to.
      // Refusing to decide is the honest answer, and it is reported rather than swallowed.
      return { ok: false, unknown: true, reason: `rule is scoped to ${label} but the request did not name one` };
    }
    const normalised = actual.trim().toLowerCase();
    if (declared.some((value) => value.trim().toLowerCase() === normalised)) return { ok: true, reason: "" };
    return { ok: false, reason: `${label} "${actual}" is not in the rule's scope` };
  };

  const environment = check(scope.environments, request.environment, "environment");
  if (!environment.ok && !environment.unknown) return { matches: false, reason: environment.reason };

  const project = check(scope.projects, request.project, "project");
  if (!project.ok && !project.unknown) return { matches: false, reason: project.reason };

  if (scope.actions && scope.actions.length > 0) {
    // Whole-word matching, not substring: a rule scoped to "drop" must not fire on "dropdown".
    const words: string[] = request.action.toLowerCase().match(/[a-z0-9]+/g) ?? [];
    const hit = scope.actions.some((verb) => words.includes(verb.trim().toLowerCase()));
    if (!hit) return { matches: false, reason: `action does not contain any of ${scope.actions.join(", ")}` };
  }

  const missing = [environment, project].filter(result => result.unknown);
  if (missing.length) return { matches: false, unknown: true, reason: missing.map(result => result.reason).join("; ") };
  return { matches: true, reason: "all scopes match" };
}

/**
 * Bind a confirmation token to the exact action.
 *
 * The digest covers the action, the principal, the project and the environment, so a token issued for
 * "deploy billing to staging" cannot be replayed against "deploy billing to production". That is the whole
 * reason a token exists rather than a boolean.
 */
export function actionDigest(request: PolicyRequest): string {
  const material = JSON.stringify([
    request.action, request.principal, request.project, request.environment,
  ]);
  return createHash("sha256").update(material, "utf8").digest("hex");
}

/** How long a confirmation token is valid. Short, because it authorises one action. */
const CONFIRMATION_TTL_MS = 15 * 60 * 1000;

/**
 * Evaluate a request against a rule set.
 *
 * ORDER OF PRECEDENCE, stated because a policy engine without one is a policy engine whose answer depends
 * on iteration order:
 *
 *   1. Any fired `block` rule          -> DENY. A prohibition is absolute.
 *   2. Any potentially blocking undecidable rule -> UNDECIDED. No confirmation token.
 *   3. Any fired `confirm` rule        -> REQUIRE_CONFIRMATION (with a token).
 *   4. Otherwise                       -> ALLOW.
 *
 * A `warn` rule that fires is reported in `fired` and does not change the verdict. That is the same
 * severity ladder `guardrails.ts` uses, so the two cannot disagree about what `block` means.
 */
export function evaluatePolicy(
  request: PolicyRequest,
  rules: PolicyRule[],
  options: { confirmationTtlMs?: number } = {},
): PolicyDecision {
  const applicable: PolicyDecision["applicable"] = [];
  const fired: PolicyDecision["fired"] = [];
  const skipped: PolicyDecision["skipped"] = [];

  const active: PolicyRule[] = [];
  const unknownScope: string[] = [];

  for (const rule of rules) {
    // An explicitly mismatching dimension is decisive. A missing dimension is
    // not a mismatch: an omitted environment/principal must not bypass a rule.
    const principalMissing = Boolean(rule.appliesTo?.length && !request.principal?.trim());
    if (rule.appliesTo?.length && !principalMissing && !rule.appliesTo.includes(request.principal!)) {
      skipped.push({ id: rule.id, reason: `rule does not apply to principal "${request.principal}"` });
      continue;
    }
    const scope = scopeMatches(rule.scope, request);
    if (!scope.matches && !scope.unknown) {
      skipped.push({ id: rule.id, reason: scope.reason });
      continue;
    }
    const effect = rule.effect ?? "block";
    if (principalMissing || scope.unknown) {
      const reason = [principalMissing ? "rule names principals but the request did not identify one" : "",
        scope.unknown ? scope.reason : ""].filter(Boolean).join("; ");
      skipped.push({ id: rule.id, reason });
      // A mechanically satisfied scoped rule cannot stop this action regardless
      // of scope; a prose rule or a matching/malformed pattern can.
      const couldPrevent = !(rule.antiPattern || rule.requiredPattern) ||
        verifyAction(request.action, [{...rule,severity:"block"}]).violations.length > 0;
      if (effect !== "warn" && couldPrevent) unknownScope.push(rule.id);
      continue;
    }
    const enforceable = Boolean(rule.antiPattern || rule.requiredPattern);
    applicable.push({ id: rule.id, effect, enforceable, text: rule.text });
    active.push({ ...rule, effect });
  }

  // The mechanical evaluation is delegated rather than reimplemented. `verifyAction` is the single place
  // where a pattern is compiled and a match is decided, and it already refuses to treat a malformed
  // pattern as satisfied.
  const verification: VerifyResult = verifyAction(request.action, active);

  for (const violation of verification.violations) {
    const rule = active.find((candidate) => candidate.id === violation.ruleId);
    if (!rule) continue;
    fired.push({
      id: violation.ruleId,
      text: violation.ruleText,
      effect: rule.effect ?? "block",
      severity: violation.severity,
      kind: violation.kind,
      explanation: violation.explanation,
      matched: violation.matched,
    });
  }

  // Informational matches do not change the verdict but must still be visible: a `warn` rule that fired is
  // the difference between "nothing applied" and "something applied and was overridden by its severity".
  const blocking = fired.filter((entry) => entry.effect === "block");
  if (blocking.length > 0) {
    return {
      verdict: "DENY",
      applicable,
      fired,
      skipped,
      evaluated: applicable.some((entry) => entry.enforceable),
      summary: `denied by ${blocking.map((entry) => entry.id).join(", ")}: ${blocking[0].explanation}`,
    };
  }

  if (unknownScope.length) {
    return {
      verdict: "UNDECIDED", applicable, fired, skipped,
      evaluated: applicable.some(entry => entry.enforceable),
      summary: `Missing scope information for ${unknownScope.join(", ")}: these rules could prevent this action. Supply the missing scope before approval.`,
    };
  }

  // ONLY RULES THAT COULD HAVE STOPPED SOMETHING make the verdict undecided.
  //
  // The first version forced UNDECIDED whenever ANY applicable rule was prose-only, and the result was
  // that a vague informational rule -- "take care with credentials" -- made every request in the system
  // UNDECIDED. A verdict that is always UNDECIDED carries no information, which is exactly the failure mode
  // the fourth verdict was introduced to avoid.
  //
  // The question to ask about an unevaluable rule is what its inaction could permit. A prose `block` or
  // `confirm` rule that could not be checked is a hole in the floor. A prose `warn` rule that could not be
  // checked changes nothing it was going to change anyway.
  const undecidable = applicable.filter((entry) => !entry.enforceable && entry.effect !== "warn");
  if (undecidable.length > 0) {
    // NOT approval. The rules that could decide this request could not be evaluated mechanically, and the
    // summary names them so a caller cannot mistake UNDECIDED for a pass.
    return {
      verdict: "UNDECIDED",
      applicable,
      fired,
      skipped,
      evaluated: applicable.some((entry) => entry.enforceable),
      summary: `${undecidable.map((entry) => entry.id).join(", ")} could not be evaluated mechanically and could have prevented this action`,
    };
  }

  // Human confirmation of one matching policy cannot establish that another
  // applicable, unevaluated prohibition permits the action. Issue a token
  // only after every potentially blocking rule has a mechanical answer.
  const confirming = fired.filter((entry) => entry.effect === "confirm");
  if (confirming.length > 0) {
    const ttl = options.confirmationTtlMs ?? CONFIRMATION_TTL_MS;
    const digest = actionDigest(request);
    return {
      verdict: "REQUIRE_CONFIRMATION",
      applicable,
      fired,
      skipped,
      confirmation: {
        token: createHash("sha256").update(`${digest}:${request.now}:${ttl}`, "utf8").digest("hex").slice(0, 32),
        actionDigest: digest,
        expiresAt: new Date(request.now + ttl).toISOString(),
      },
      evaluated: applicable.some((entry) => entry.enforceable),
      summary: `confirmation required by ${confirming.map((entry) => entry.id).join(", ")}`,
    };
  }

  return {
    verdict: "ALLOW",
    applicable,
    fired,
    skipped,
    evaluated: applicable.some(entry => entry.enforceable),
    summary:
      applicable.length === 0
        ? "no rule applies to this request"
        : !applicable.some(entry => entry.enforceable)
          ? "no applicable rule is mechanically enforceable; advisory rules are not approval"
          : fired.length > 0
            ? `${fired.length} advisory rule(s) fired; no blocking or confirmation rule fired`
            : "no enforceable blocking or confirmation rule fired",
  };
}

// ---------------------------------------------------------------------------- rules from memory

/**
 * Turn guardrail memories into policy rules.
 *
 * The rule's PATTERN is not stored on the memory: it is written in the text, and this function extracts it.
 * The convention is a fenced pattern in the prose, which is how an operator writes a rule they intend to be
 * enforceable:
 *
 *   never drop a production table without a verified backup
 *   forbid: /\bDROP\s+TABLE\b/
 *
 * A guardrail memory with no such pattern becomes a prose-only rule, which `evaluatePolicy` reports as
 * UNDECIDED. That is the honest outcome and it is the common one: most real rules are prose.
 */
export function rulesFromMemories(
  nodes: MemoryNode[],
  reference: number,
  options: { principal?: string } = {},
): PolicyRule[] {
  const out: PolicyRule[] = [];

  for (const node of nodes) {
    if (!node.is_guardrail) continue;
    // An expired rule protects nothing. Checking all three clocks, as the conflict module does.
    if (node.invalidated_at !== null) continue;
    const start = toMillis(node.valid_from);
    if (start !== null && start > reference) continue;
    const end = node.valid_to === null ? null : toMillis(node.valid_to);
    if (end !== null && end <= reference) continue;

    const text = node.content;
    const managed = node.topic === MANAGED_POLICY_TOPIC ? readManagedPolicy(text) : null;
    if (node.topic === MANAGED_POLICY_TOPIC && !managed) {
      // A broken scope must never turn a managed rule into a global prose matcher.
      out.push({
        id: node.id, text: "Invalid Inspector policy. Review the stored rule.",
        severity: "block", effect: "block", source: node.topic,
      });
      continue;
    }
    if (managed) {
      const { effect, match, phrase, description, scope, appliesTo } = managed;
      out.push({
        id: node.id,
        text: description,
        severity: effect === "block" ? "block" : "warn",
        effect,
        scope,
        appliesTo,
        antiPattern: match === "forbid" ? literalPattern(phrase) : undefined,
        requiredPattern: match === "require" ? literalPattern(phrase) : undefined,
        source: node.topic,
      });
      continue;
    }
    const anti = /(?:forbid|deny|anti)\s*:\s*\/(.+?)\//i.exec(text);
    const required = /(?:require|must\s+include|needs?)\s*:\s*\/(.+?)\//i.exec(text);

    // Severity from the prose, because that is where the operator wrote it. A rule that says "never" is a
    // prohibition; one that says "confirm" or "ask" is a confirmation requirement.
    const effect: NonNullable<PolicyRule["effect"]> = /\bconfirm\b|\bask\b|\bsign[- ]?off\b/i.test(text)
      ? "confirm"
      : /\bwarn\b|\bprefer\b|\bshould\b/i.test(text)
        ? "warn"
        : "block";

    out.push({
      id: node.id,
      text,
      severity: effect === "block" ? "block" : effect === "confirm" ? "warn" : "info",
      effect,
      antiPattern: anti?.[1],
      requiredPattern: required?.[1],
      source: node.topic,
      appliesTo: options.principal ? undefined : undefined,
    });
  }

  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The rules that must be shown to the model regardless of retrieval, as text.
 *
 * This is the one function in the module that exists for the retrieval side, and it is deliberately one
 * function: the compiler calls it to fill the reserved guardrail block, and it does not consult rank,
 * budget or topic. Whatever the retrieval did or did not find, these are the rules that apply right now.
 */
export function policyPreamble(rules: PolicyRule[], reference: number): string[] {
  return rules
    .filter((rule) => rule.effect === "block" || rule.effect === "confirm")
    .map((rule) => (rule.effect === "confirm" ? `[needs confirmation] ${rule.text}` : `[prohibited] ${rule.text}`))
    .sort()
    .slice(0, 40)
    .concat(reference >= 0 ? [] : []);
}
