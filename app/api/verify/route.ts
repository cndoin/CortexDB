import { NextResponse } from "next/server";
import {
  BUILTIN_GUARDRAILS,
  verifyAction,
  type GuardrailRule,
} from "../../../src/engine/guardrails.js";

/**
 * Verify a proposed action against the guardrail library.
 *
 * Deliberately stateless and read-only: this endpoint answers "would this be blocked" and
 * writes nothing. The MCP tool is the one that also consults stored memories.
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

  const result = verifyAction(action, BUILTIN_GUARDRAILS);

  return NextResponse.json({
    verdict: result.verdict,
    enforced: result.enforced,
    interpretation:
      result.verdict === "BLOCKED"
        ? "This matches a rule that forbids it. The violations name the rule and the exact text that fired."
        : result.enforced
          ? "No enforceable rule fired. This is not a safety proof — only the absence of a pattern match."
          : "No rule could be enforced mechanically, so nothing was checked.",
    action: result.action,
    violations: result.violations,
    notices: result.notices,
    evaluated: result.evaluated,
    // The full rule library, so the panel can show what IS enforced rather than only what
    // fired. A user who cannot see the rules cannot tell a pass from a gap.
    rules: BUILTIN_GUARDRAILS.map((rule: GuardrailRule) => ({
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

/** The rule library, for a GET so the panel can render before anything is submitted. */
export async function GET() {
  return NextResponse.json({
    rules: BUILTIN_GUARDRAILS.map((rule: GuardrailRule) => ({
      id: rule.id,
      text: rule.text,
      severity: rule.severity,
      antiPattern: rule.antiPattern ?? null,
      requiredPattern: rule.requiredPattern ?? null,
      rationale: rule.rationale ?? null,
      enforceable:
        rule.antiPattern !== undefined || rule.requiredPattern !== undefined,
    })),
    enforceable_count: BUILTIN_GUARDRAILS.filter(
      (rule) => rule.antiPattern !== undefined || rule.requiredPattern !== undefined
    ).length,
    total_count: BUILTIN_GUARDRAILS.length,
  });
}
