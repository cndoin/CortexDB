import { NextResponse } from "next/server";
import {
  BUILTIN_GUARDRAILS,
  verifyAction,
  type GuardrailRule,
} from "../../../src/engine/guardrails.js";
import { getService } from "@/app/lib/service";
import { MANAGED_POLICY_TOPIC } from "@/src/engine/managed-policy";
import { evaluatePolicy, rulesFromMemories, type PolicyRule, type PolicyRequest } from "@/src/engine/policy";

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
  const library = activeManagedPolicies(scopeInput.now);
  // Use the same decision procedure as the core. In particular, omitted scope
  // is not a known mismatch if a policy could prevent the proposed action.
  // Map built-in advisory rules to warn so core verdicts preserve their meaning.
  const builtins: PolicyRule[] = BUILTIN_GUARDRAILS.map(rule => ({
    ...rule, effect: rule.severity === "block" ? "block" : "warn",
  }));
  const rules = [...builtins, ...library];
  const decision = evaluatePolicy(scopeInput, rules);
  const applicableIds = new Set(decision.applicable.map(rule => rule.id));
  // Keep the Inspector's detailed pattern evidence and advisory presentation.
  // The authoritative policy decision, not this presentation, sets permission.
  const result = verifyAction(action, rules.filter(rule => applicableIds.has(rule.id)));
  const verdict = decision.verdict === "DENY" ? "BLOCKED"
    : decision.verdict === "ALLOW" ? (result.verdict === "WARN" ? "WARN" : "PASS")
      : decision.verdict;

  return NextResponse.json({
    verdict,
    enforced: result.enforced,
    interpretation:
      verdict === "BLOCKED"
        ? "This matches a rule that forbids it. The violations name the rule and the exact text that fired."
        : verdict === "REQUIRE_CONFIRMATION"
          ? "A policy requires human confirmation before running this action."
          : verdict === "UNDECIDED"
            ? decision.summary
          : verdict === "WARN"
            ? "A warning rule matched. Review the highlighted rules before running this action."
            : result.enforced
          ? "No enforceable rule fired. This is not a safety proof — only the absence of a pattern match."
          : "No rule could be enforced mechanically, so nothing was checked.",
    action: result.action,
    violations: result.violations,
    notices: [...result.notices, ...decision.skipped.map(rule => `${rule.id}: ${rule.reason}`)],
    evaluated: result.evaluated,
    skippedScopedRules: decision.skipped.length,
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

function activeManagedPolicies(reference = Date.now()) {
  const builtinIds = new Set(BUILTIN_GUARDRAILS.map(({ id }) => id));
  const stored = getService().allNodesAsNodes().filter((node) =>
    !builtinIds.has(node.id) && node.is_guardrail && node.topic === MANAGED_POLICY_TOPIC,
  );
  return rulesFromMemories(stored, reference);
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
