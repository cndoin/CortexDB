import { NextResponse } from "next/server";
import {
  BUILTIN_GUARDRAILS,
  verifyAction,
  type GuardrailRule,
} from "../../../src/engine/guardrails.js";
import { getService } from "@/app/lib/service";
import { MANAGED_POLICY_TOPIC } from "@/src/engine/managed-policy";
import { rulesFromMemories, scopeMatches, type PolicyRequest } from "@/src/engine/policy";

/**
 * Verify a proposed action against the guardrail library.
 *
 * The read-only Inspector verifier includes built-in rules and literal policies created in its editor.
 */
export async function POST(request: Request) {
  let body: unknown;

  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "request body must be JSON" }, { status: 400 });
  }

  const input = (body ?? {}) as Record<string, unknown>;
  const action = typeof input.action === "string" ? input.action : "";

  if (action.trim().length === 0) {
    return NextResponse.json(
      { error: "`action` is required and must be a non-empty string" },
      { status: 400 }
    );
  }

  // A cap, so a pathological payload cannot make the regex engine the bottleneck. 8KB is far
  // more than any command line and enough for a code snippet.
  if (action.length > 8192) {
    return NextResponse.json(
      { error: "`action` must be 8192 characters or fewer" },
      { status: 400 }
    );
  }

  const scopeInput: PolicyRequest = { action, now: Date.now() };
  for (const field of ["principal", "project", "environment"] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^[\w.:-]{1,80}$/.test(value.trim())) {
      return NextResponse.json({ error: `Invalid ${field} name.` }, { status: 400 });
    }
    scopeInput[field] = value.trim();
  }
  const library = activeManagedPolicies();
  const managed = library.filter((rule) =>
    scopeMatches(rule.scope, scopeInput).matches &&
    (!rule.appliesTo?.length || rule.appliesTo.includes(scopeInput.principal ?? "")));
  const rules = [...BUILTIN_GUARDRAILS, ...library];
  const result = verifyAction(action, [...BUILTIN_GUARDRAILS, ...managed]);
  const confirmations = new Set(managed.filter((rule) => rule.effect === "confirm").map((rule) => rule.id));
  const verdict = result.verdict !== "BLOCKED" && result.violations.some(({ ruleId }) => confirmations.has(ruleId))
    ? "REQUIRE_CONFIRMATION"
    : result.verdict !== "BLOCKED" && managed.some((rule) => !rule.antiPattern && !rule.requiredPattern)
      ? "UNDECIDED"
      : result.verdict;

  return NextResponse.json({
    verdict,
    enforced: result.enforced,
    interpretation:
      verdict === "BLOCKED"
        ? "This matches a rule that forbids it. The violations name the rule and the exact text that fired."
        : verdict === "REQUIRE_CONFIRMATION"
          ? "A policy requires human confirmation before running this action."
          : verdict === "UNDECIDED"
            ? "A stored policy is invalid. Review it in Management before proceeding."
          : verdict === "WARN"
            ? "A warning rule matched. Review the highlighted rules before running this action."
            : result.enforced
          ? "No enforceable rule fired. This is not a safety proof — only the absence of a pattern match."
          : "No rule could be enforced mechanically, so nothing was checked.",
    action: result.action,
    violations: result.violations,
    notices: result.notices,
    evaluated: result.evaluated,
    skippedScopedRules: library.length - managed.length,
    // The full rule library, so the panel can show what IS enforced rather than only what
    // fired. A user who cannot see the rules cannot tell a pass from a gap.
    rules: rules.map((rule: GuardrailRule) => ({
      id: rule.id,
      text: rule.text,
      severity: rule.severity,
      antiPattern: rule.antiPattern ?? null,
      requiredPattern: rule.requiredPattern ?? null,
      rationale: rule.rationale ?? null,
      enforceable:
        rule.antiPattern !== undefined || rule.requiredPattern !== undefined,
    })),
  });
}

function activeManagedPolicies() {
  const builtinIds = new Set(BUILTIN_GUARDRAILS.map(({ id }) => id));
  const stored = getService().allNodesAsNodes().filter((node) =>
    !builtinIds.has(node.id) && node.is_guardrail && node.topic === MANAGED_POLICY_TOPIC,
  );
  return rulesFromMemories(stored, Date.now());
}

/** The rule library, for a GET so the panel can render before anything is submitted. */
export function GET() {
  const rules = [...BUILTIN_GUARDRAILS, ...activeManagedPolicies()];
  return NextResponse.json({
    rules: rules.map((rule: GuardrailRule) => ({
      id: rule.id,
      text: rule.text,
      severity: rule.severity,
      antiPattern: rule.antiPattern ?? null,
      requiredPattern: rule.requiredPattern ?? null,
      rationale: rule.rationale ?? null,
      enforceable:
        rule.antiPattern !== undefined || rule.requiredPattern !== undefined,
    })),
    enforceable_count: rules.filter(
      (rule) => rule.antiPattern !== undefined || rule.requiredPattern !== undefined
    ).length,
    total_count: rules.length,
  }, { headers: { "Cache-Control": "no-store" } });
}
