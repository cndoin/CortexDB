/**
 * Retention policy: when a memory stops being kept, and what "stopped being kept" means (module 18).
 *
 * THE DESIGN QUESTION THIS ANSWERS. "Delete old data" is ambiguous in exactly the way that loses data
 * accidentally. Three different things can be meant, and conflating them is how a retention feature becomes a
 * data-loss incident:
 *
 *   EXPIRED    the fact's validity ended long ago, but the user never asked for it to be gone. The history is
 *              still worth having: "what was the timeout in 2023" is a legitimate question.
 *   SUPERSEDED the fact was replaced and nobody has queried it since. The redirect index still needs it, or a
 *              question phrased in the old vocabulary loses its answer.
 *   FORGOTTEN  the user asked for it to be gone. This is erasure, not retention, and it is irreversible.
 *
 * So this module ONLY ever produces ARCHIVE or ERASE recommendations, never a delete, and never for a reason
 * the caller did not opt into. A policy object with no rules retains everything, which is the safe default:
 * a retention feature that ships enabled is a retention feature that eventually deletes something nobody meant
 * to lose.
 *
 * WHAT IT WILL NOT DO. It does not archive a guardrail, and it does not archive a fact whose validity is still
 * open. Both are stated as code rather than prose, because "we would never do that" is what every data-loss
 * postmortem says.
 */

import type { MemoryNode } from "../engine/types.js";
import { toMillis } from "../engine/temporal.js";

export interface RetentionRule {
  /** Which memories the rule considers. All conditions must match. */
  match: {
    /** Only facts whose validity has closed at least this long ago. */
    validEndedBeforeMs?: number;
    /** Only facts not accessed within this window. */
    inactiveForMs?: number;
    /** Only facts whose alpha (confidence) is at or below this. */
    maxAlpha?: number;
    /** Restrict to one topic. */
    topic?: string;
  };
  /** What to do with a match. `archive` keeps it but hides it from search; `erase` removes it. */
  action: "archive" | "erase";
  /** A human-readable reason, carried into the report so an operator can see WHY. */
  reason: string;
}

export interface RetentionPolicy {
  rules: RetentionRule[];
}

export interface RetentionDecision {
  id: string;
  action: "archive" | "erase" | "keep";
  reason: string;
  /** The facts that made this decision apply, so a report does not have to be trusted. */
  evidence: Record<string, string | number | boolean | null>;
}

export interface RetentionReport {
  /** Evaluated at this instant. */
  now: number;
  /** Every fact the policy produced an action for. */
  decisions: RetentionDecision[];
  /** Facts explicitly kept, with the reason. Present so "kept" is distinguishable from "not considered". */
  kept: RetentionDecision[];
  /** Counts by action, for a summary line. */
  summary: { archive: number; erase: number; keep: number };
}

/**
 * Facts that must never be archived or erased by a retention rule.
 *
 * A guardrail is a standing instruction. Archiving one because it is old would be silently withdrawing a rule
 * the user never withdrew -- the exact failure the write path refuses when it rejects superseding a guardrail.
 */
function isProtected(node: MemoryNode): { protected: boolean; why: string } {
  if (node.is_guardrail === true) {
    return { protected: true, why: "a guardrail is a standing instruction and is never retired by age" };
  }
  if (node.valid_to === null) {
    return { protected: true, why: "validity is still open, so the fact is not historical" };
  }
  return { protected: false, why: "" };
}

/**
 * Evaluate a policy against a set of nodes. Pure: no database, no writes, no clock beyond `now`.
 *
 * Purity is deliberate. A retention policy that reads the clock and writes in the same call cannot be tested
 * for the case that matters most -- "what WOULD this delete" -- without deleting it.
 */
export function evaluateRetention(
  nodes: MemoryNode[],
  policy: RetentionPolicy,
  now: number,
): RetentionReport {
  const decisions: RetentionDecision[] = [];
  const kept: RetentionDecision[] = [];

  for (const node of nodes) {
    const guard = isProtected(node);
    if (guard.protected) {
      kept.push({ id: node.id, action: "keep", reason: guard.why, evidence: { is_guardrail: node.is_guardrail === true, valid_to: node.valid_to } });
      continue;
    }

    // First matching rule wins, and rules are evaluated in order. Order matters because an `archive` rule and an
    // `erase` rule can both match one fact, and the operator's ordering is the answer to which applies.
    let decided: RetentionDecision | undefined;
    for (const rule of policy.rules) {
      const match = matchRule(node, rule, now);
      if (match.matched) {
        decided = {
          id: node.id,
          action: rule.action,
          reason: rule.reason,
          evidence: match.evidence,
        };
        break;
      }
    }

    if (decided) decisions.push(decided);
    else {
      kept.push({
        id: node.id,
        action: "keep",
        reason: "no retention rule matched",
        evidence: { valid_to: node.valid_to, alpha: node.alpha },
      });
    }
  }

  return {
    now,
    decisions,
    kept,
    summary: {
      archive: decisions.filter((decision) => decision.action === "archive").length,
      erase: decisions.filter((decision) => decision.action === "erase").length,
      keep: kept.length,
    },
  };
}

/** Test one rule against one node, returning the evidence that decided it. */
function matchRule(
  node: MemoryNode,
  rule: RetentionRule,
  now: number,
): { matched: boolean; evidence: Record<string, string | number | boolean | null> } {
  // Alpha is recorded unconditionally, not only when a rule names it. A report has to let an operator recompute
  // the decision from the report alone, and "matched the idle rule" is only checkable if the numbers the rule
  // compared are in the evidence -- `maxAlpha` and `validEndedBeforeMs` were already unconditional, which made
  // their absence here an inconsistency rather than a choice.
  const evidence: Record<string, string | number | boolean | null> = {
    alpha: node.alpha,
    is_guardrail: node.is_guardrail === true,
    // `?? null` rather than the raw value: a row written before typing existed has an empty string, and a row
    // from a Partial may be undefined. Both are "no type recorded", which null says without inventing one.
    memory_type: node.memory_type ?? null,
  };

  if (rule.match.validEndedBeforeMs !== undefined) {
    // `valid_to` is guaranteed non-null here: an open interval was filtered out by `isProtected`.
    const ended = toMillis(node.valid_to);
    evidence.valid_to = node.valid_to;
    if (ended === null) return { matched: false, evidence };
    evidence.age_ms = now - ended;
    if (now - ended < rule.match.validEndedBeforeMs) return { matched: false, evidence };
  }

  if (rule.match.inactiveForMs !== undefined) {
    const lastActive = toMillis(node.last_activated_at);
    evidence.last_activated_at = node.last_activated_at;
    if (lastActive === null) return { matched: false, evidence };
    evidence.idle_ms = now - lastActive;
    if (now - lastActive < rule.match.inactiveForMs) return { matched: false, evidence };
  }

  if (rule.match.maxAlpha !== undefined) {
    evidence.alpha = node.alpha;
    if (node.alpha > rule.match.maxAlpha) return { matched: false, evidence };
  }

  if (rule.match.topic !== undefined) {
    evidence.topic = node.topic;
    if (String(node.topic) !== rule.match.topic) return { matched: false, evidence };
  }

  return { matched: true, evidence };
}

/** A policy that keeps everything. The safe default, and what an unconfigured deployment gets. */
export const RETAIN_ALL: RetentionPolicy = { rules: [] };

/**
 * Read a policy from an environment string.
 *
 * WHY A STRING AND NOT A CONFIG FILE. A retention policy that deletes data should be reviewable in the place
 * the deployment is configured, and an environment variable is where that is for a container. The format is
 * deliberately terse and the parser REFUSES anything it does not understand rather than dropping the rule --
 * a silently ignored retention rule means data is kept when the operator believed it was being deleted, and
 * the opposite mistake (a rule applied that nobody wrote) is worse.
 *
 * `CORTEXDB_RETENTION="archive-idle:2592000000"` -- archive anything idle for 30 days.
 * `CORTEXDB_RETENTION="erase-old:31536000000/erase"` -- erase validity that ended over a year ago.
 */
export function parseRetentionPolicy(spec: string | undefined): RetentionPolicy {
  if (spec === undefined || spec.trim() === "") return RETAIN_ALL;

  const rules: RetentionRule[] = [];
  for (const raw of spec.split(",")) {
    const entry = raw.trim();
    if (entry === "") continue;

    const [head, action = "archive", topic, extra] = entry.split("/");
    if (extra !== undefined || (topic !== undefined && !topic.trim())) {
      throw new Error("retention rule requires a single non-empty topic when scoped");
    }
    const [kind, value, suffix] = head.split(":");
    if (!value?.trim() || suffix !== undefined) throw new Error(`retention rule "${entry}" must be <kind>:<milliseconds>`);

    const ms = Number(value);
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`retention rule "${entry}" has a non-numeric or negative duration`);
    }
    if (action !== "archive" && action !== "erase") {
      throw new Error(`retention action "${action}" must be archive or erase`);
    }

    const match: RetentionRule["match"] = {};
    switch (kind) {
      case "archive-idle":
        // Named to read as an instruction: "archive when idle for N".
        match.inactiveForMs = ms;
        match.validEndedBeforeMs = 0;
        break;
      case "erase-old":
        match.validEndedBeforeMs = ms;
        break;
      case "erase-faint":
        match.validEndedBeforeMs = 0;
        match.maxAlpha = Number(value) / 1000;
        break;
      default:
        throw new Error(`retention rule kind "${kind}" is not one of archive-idle, erase-old, erase-faint`);
    }
    if (topic !== undefined) match.topic = topic;

    rules.push({
      match,
      action,
      reason: `${kind} ${value}ms${topic === undefined ? "" : ` in topic ${topic}`}`,
    });
  }

  return { rules };
}
