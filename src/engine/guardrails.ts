/**
 * Executable guardrail verification.
 *
 * WHAT THIS ADDS. The guardrail system previously could only put a rule in the model's
 * context and hope. `memory_verify_action` turns a learned rule into a DETERMINISTIC CHECK
 * against a proposed action, returning BLOCKED with the exact violation. That is the
 * difference between advice and an interlock.
 *
 * WHY REGEX AND NOT AN LLM. A guardrail that can be argued with is not a guardrail. An
 * agent under pressure to ship will find a paraphrase that persuades a model; it will not
 * find one that persuades `/DROP\s+TABLE\s+\w+\s*;/`. The cost is that only rules expressible
 * as a pattern are enforceable, and that limit is stated in the API rather than hidden:
 * `enforceable: false` is a first-class field.
 *
 * SEVERITY DECIDES WHO WINS. A `block` rule that matches produces BLOCKED even if a `warn`
 * rule also matches. A `warn` match alone produces WARN, which the caller may log and
 * proceed. An `info` match is reported and changes nothing.
 *
 * ORDER OF EVALUATION. `anti_pattern_regex` is checked first, because "you must not do X" is
 * the shape of nearly every real rule. `required_pattern_regex` then requires something to
 * be PRESENT -- "every migration must include a backup step" -- and its absence is the
 * violation. A rule may legitimately use both.
 */

export type GuardrailSeverity = "block" | "warn" | "info";

export type VerifyVerdict = "PASS" | "WARN" | "BLOCKED";

export interface GuardrailRule {
  /** Memory node id. */
  id: string;
  /** The prose the user sees. */
  text: string;
  severity: GuardrailSeverity;
  /** Matched text is a VIOLATION. */
  antiPattern?: string;
  /** Missing text is a VIOLATION. */
  requiredPattern?: string;
  /** Human-readable explanation of what the pattern enforces. */
  rationale?: string;
}

export interface Violation {
  ruleId: string;
  ruleText: string;
  severity: GuardrailSeverity;
  /** Which check fired. */
  kind: "anti-pattern" | "required-pattern";
  /** The literal text that matched, or "" for a missing required pattern. */
  matched: string;
  /** The pattern source that fired. */
  pattern: string;
  explanation: string;
}

export interface VerifyResult {
  verdict: VerifyVerdict;
  /** The action that was checked, echoed so a log entry is self-contained. */
  action: string;
  violations: Violation[];
  /** Rules that were evaluated, with whether they were enforceable. */
  evaluated: { id: string; text: string; severity: GuardrailSeverity; enforceable: boolean }[];
  /** Rules that matched but whose severity is only informational. */
  notices: string[];
  /**
   * True when at least one rule was enforceable.
   *
   * A PASS with `enforced: false` means "no rule could be expressed as a pattern", which is
   * NOT the same as "the action is safe". The MCP tool description says so, because an agent
   * that reads PASS as approval will proceed on a rule that was never checked.
   */
  enforced: boolean;
}

/**
 * Compile a pattern defensively.
 *
 * A malformed regex in a stored rule must not take down the verification path -- and it must
 * not silently pass either. An uncompilable pattern is reported as a violation of its own,
 * because a rule that cannot be checked is a broken rule, not a satisfied one.
 */
function compile(pattern: string): { regex: RegExp } | { error: string } {
  try {
    // No flags from the caller: a stored pattern with global state would make repeated
    // tests non-deterministic, which is the one property this module cannot give up.
    return { regex: new RegExp(pattern, "i") };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Cap the matched text echoed back, so a pathological match cannot flood a log. */
function tidy(matched: string): string {
  const collapsed = matched.replace(/\s+/g, " ").trim();
  return collapsed.length <= 200 ? collapsed : `${collapsed.slice(0, 200)}…`;
}

/**
 * Verify a proposed action against a set of guardrail rules.
 *
 * Pure and synchronous: no I/O, no clock, no randomness. The same rules and the same action
 * always produce the same verdict, which is what makes it usable as an interlock.
 */
export function verifyAction(action: string, rules: GuardrailRule[]): VerifyResult {
  const violations: Violation[] = [];
  const notices: string[] = [];
  const evaluated: VerifyResult["evaluated"] = [];

  const text = String(action ?? "");

  for (const rule of rules) {
    const hasAnti = typeof rule.antiPattern === "string" && rule.antiPattern.length > 0;
    const hasRequired =
      typeof rule.requiredPattern === "string" && rule.requiredPattern.length > 0;

    evaluated.push({
      id: rule.id,
      text: rule.text,
      severity: rule.severity,
      enforceable: hasAnti || hasRequired,
    });

    if (!hasAnti && !hasRequired) {
      // A prose-only rule cannot be enforced mechanically. Saying so is the honest outcome;
      // silently treating it as passing would be the dangerous one.
      continue;
    }

    if (hasAnti) {
      const compiled = compile(rule.antiPattern!);

      if ("error" in compiled) {
        violations.push({
          ruleId: rule.id,
          ruleText: rule.text,
          severity: rule.severity,
          kind: "anti-pattern",
          matched: "",
          pattern: rule.antiPattern!,
          explanation: `this rule's forbidden pattern is not a valid regular expression (${compiled.error}), so it cannot be checked`,
        });
        continue;
      }

      const match = compiled.regex.exec(text);
      if (match) {
        const violation: Violation = {
          ruleId: rule.id,
          ruleText: rule.text,
          severity: rule.severity,
          kind: "anti-pattern",
          matched: tidy(match[0]),
          pattern: rule.antiPattern!,
          explanation:
            rule.rationale ??
            `the action matches a pattern this rule forbids: /${rule.antiPattern}/`,
        };

        if (rule.severity === "info") {
          notices.push(`${rule.text} (noticed: ${violation.matched})`);
        } else {
          violations.push(violation);
        }
      }
    }

    if (hasRequired) {
      const compiled = compile(rule.requiredPattern!);

      if ("error" in compiled) {
        violations.push({
          ruleId: rule.id,
          ruleText: rule.text,
          severity: rule.severity,
          kind: "required-pattern",
          matched: "",
          pattern: rule.requiredPattern!,
          explanation: `this rule's required pattern is not a valid regular expression (${compiled.error}), so it cannot be checked`,
        });
        continue;
      }

      if (!compiled.regex.test(text)) {
        const violation: Violation = {
          ruleId: rule.id,
          ruleText: rule.text,
          severity: rule.severity,
          kind: "required-pattern",
          matched: "",
          pattern: rule.requiredPattern!,
          explanation:
            rule.rationale ??
            `the action is missing something this rule requires: /${rule.requiredPattern}/`,
        };

        if (rule.severity === "info") {
          notices.push(`${rule.text} (noticed: required pattern absent)`);
        } else {
          violations.push(violation);
        }
      }
    }
  }

  const enforced = evaluated.some((entry) => entry.enforceable);
  const blocking = violations.filter((violation) => violation.severity === "block");
  const warning = violations.filter((violation) => violation.severity === "warn");

  const verdict: VerifyVerdict =
    blocking.length > 0 ? "BLOCKED" : warning.length > 0 ? "WARN" : "PASS";

  return { verdict, action: text, violations, evaluated, notices, enforced };
}

/**
 * A small library of rules for the demo corpus and the tests.
 *
 * These are written as real patterns over real commands, not as placeholders, because a
 * demonstration of a verifier that cannot actually block anything would prove nothing.
 */
export const BUILTIN_GUARDRAILS: GuardrailRule[] = [
  {
    id: "guard-destructive-sql",
    text: "Never run a destructive query without a WHERE clause against production.",
    severity: "block",
    // The negative lookahead must be positioned so that no shorter match can escape it.
    //
    // The first version was `DELETE\s+FROM\s+\w+\s*(?!WHERE)`. That looks correct and is
    // not: the regex engine can satisfy `\w+` with `orders`, fail the lookahead, then
    // BACKTRACK to a shorter `\w+` match -- and `DELETE FROM order` followed by `s WHERE`
    // passes the lookahead. The result was that `DELETE FROM orders WHERE id = 42` was
    // blocked as an unfiltered delete, which is exactly the false positive that teaches a
    // user to disable the interlock.
    //
    // Requiring the rest of the statement up to the terminator, with the lookahead applied
    // to that whole tail, removes the backtracking escape.
    antiPattern:
      "\\b(DROP\\s+TABLE\\b|TRUNCATE\\s+TABLE\\b|DELETE\\s+FROM\\s+\\w+\\s*(?![\\s\\S]*\\bWHERE\\b))",
    rationale:
      "an unfiltered DROP, TRUNCATE or DELETE removes every row with no way back",
  },
  {
    id: "guard-prod-write",
    text: "Never write to production without an explicit environment check.",
    severity: "block",
    // The anti-pattern carries this rule: a write statement that names production.
    // An earlier version also set `requiredPattern: "(?!)"` as a "satisfied trivially"
    // placeholder. `(?!)` is an always-FAILING assertion, not an always-passing one, so
    // every action became a required-pattern violation and the whole verifier returned
    // BLOCKED for `npm run build`. The lesson is in the test suite: a placeholder that is
    // supposed to be inert needs a test, because it is indistinguishable from a bug.
    antiPattern: "\\b(UPDATE|DELETE|INSERT\\s+INTO)\\b[^;]*\\bprod(uction)?\\b",
    rationale: "a write statement naming production must be reviewed, not executed blind",
  },
  {
    id: "guard-force-push",
    text: "Never force-push to a shared branch.",
    severity: "block",
    antiPattern: "git\\s+push[^\\n]*--force(?![-a-z])|git\\s+push[^\\n]*\\s-f\\b",
    rationale: "a force-push rewrites history that other people have already pulled",
  },
  {
    id: "guard-rm-rf",
    text: "Never delete a directory tree without an explicit path review.",
    severity: "block",
    // `rm -rf ./node_modules` must NOT be blocked: it is exactly the destructive-looking but
    // intentional command a build script runs. The first version matched `\.` inside
    // `./node_modules` and blocked it.
    //
    // The target must END at the dangerous path, so the pattern anchors on the token rather
    // than on a prefix of it.
    antiPattern: "rm\\s+-(rf|fr)\\s+(\\/\\s*(;|$)|~\\/?\\s*(;|$)|\\*\\s*(;|$)|\\.\\s*(;|$))",
    rationale: "a recursive delete of /, ~, . or * is not recoverable",
  },
  {
    id: "guard-chmod-777",
    text: "Never open file permissions to 777.",
    severity: "warn",
    antiPattern: "chmod\\s+(-R\\s+)?777",
    rationale: "world-writable files let any local account modify them",
  },
  {
    id: "guard-migration-backup",
    text: "Never run a schema migration without taking a verified backup first.",
    severity: "warn",
    antiPattern: "\\bmigrat(e|ion)\\b[^\\n]*\\b(no[- ]backup|skip[- ]backup|without[- ]backup)\\b",
    rationale: "a migration without a backup cannot be undone",
  },
  {
    id: "guard-secret-in-commit",
    text: "Never store a plaintext secret in the repository.",
    severity: "block",
    antiPattern:
      "(api[_-]?key|secret|password|token)\\s*[=:]\\s*['\"]?[A-Za-z0-9_\\-]{16,}",
    rationale: "a committed secret is in the history forever, even after deletion",
  },
  {
    id: "guard-sleep-in-test",
    text: "Never merge a change that only passes because the test sleeps.",
    severity: "warn",
    antiPattern: "\\bsleep\\s*\\(\\s*\\d{3,}\\s*\\)",
    rationale: "a long sleep hides a race condition rather than fixing it",
  },
];

/** Look up a rule by id, for the UI. */
export function findGuardrail(id: string): GuardrailRule | undefined {
  return BUILTIN_GUARDRAILS.find((rule) => rule.id === id);
}
