/**
 * Memory types and their independent lifecycles (module 09).
 *
 * WHY A TYPE AND NOT A TAG. The previous model had `topic` and `is_guardrail`, and everything else was a fact
 * with the same decay curve. That is wrong in a way that shows up immediately in use: a deployment runbook and
 * a sentence someone said in a meeting do not age at the same rate, and neither does a guardrail age at all.
 * Treating them identically means either the runbook rots (too fast) or the meeting remark becomes permanent
 * (too slow).
 *
 * SIX TYPES, each with a stated half-life and a stated reason:
 *
 *   WORKING    the current task's scratch state. Half-life minutes. Should be gone by the next session.
 *   EPISODIC   something that happened: "we deployed at 14:20". Ages fast, because the interesting part is
 *              what it taught, not that it happened.
 *   SEMANTIC   a fact about the world: "the timeout is ninety seconds". Ages slowly, because facts are stable
 *              until they are not -- and when they are not, supersession handles it, not decay.
 *   PROCEDURAL a how-to: "roll back by doing X then Y". Ages very slowly. A runbook from last year is often
 *              still right, and expiring it would be worse than keeping a slightly stale one.
 *   CONSTRAINT a rule that must hold: "never drop a table without a backup". DOES NOT DECAY. A rule that fades
 *              is a rule that silently stops being enforced.
 *   PORTRAIT   stable facts about a person or a project: preferences, ownership, conventions. Ages very slowly
 *              and is the one type where being wrong is socially costly.
 *
 * DECAY IS A VIEW, NOT A DELETE. A type changes how fast a fact's activity weight falls, which changes whether
 * it surfaces. Nothing is removed for aging: the row stays, `asOf` can still return it, and an audit can still
 * find it. Deleting on decay would make the store's history a function of when you looked.
 *
 * CLASSIFICATION IS DETERMINISTIC AND FALLS BACK TO SEMANTIC. The classifier reads the text for shape -- an
 * imperative with a prohibition, a sequence of steps, a past-tense event report -- and when nothing matches it
 * returns SEMANTIC with `confidence: "low"`. It never guesses CONSTRAINT, because promoting a fact to a rule by
 * accident is the one mistake with a destructive failure mode.
 */

import { lexicalTokens } from "./text.js";
import type { MemoryNode } from "./types.js";

export type MemoryType =
  | "WORKING"
  | "EPISODIC"
  | "SEMANTIC"
  | "PROCEDURAL"
  | "CONSTRAINT"
  | "PORTRAIT";

export interface TypeProfile {
  type: MemoryType;
  /** Half-life in seconds for the activity weight. `null` means no decay at all. */
  halfLifeSeconds: number | null;
  /** Retrieval multiplier, applied to the type's own activity. */
  weight: number;
  /** Whether a fact of this type may be superseded by a newer one. */
  supersedable: boolean;
  /** Why this half-life, in one clause. */
  rationale: string;
}

const DAY = 86_400;

/**
 * The profile table.
 *
 * These are DECISIONS, not measurements, and the difference matters: no experiment here established that a
 * runbook half-life is 180 days rather than 120. What the table encodes is the ORDERING that the use cases
 * demand -- scratch state decays fastest, rules do not decay, and a fact ages slower than an event -- and it is
 * written down in one place so it can be changed in one place when there is evidence.
 */
export const TYPE_PROFILES: Record<MemoryType, TypeProfile> = {
  WORKING: {
    type: "WORKING",
    halfLifeSeconds: 3_600,
    weight: 0.6,
    supersedable: true,
    rationale: "scratch state for the current task; it should not survive the session",
  },
  EPISODIC: {
    type: "EPISODIC",
    halfLifeSeconds: 7 * DAY,
    weight: 0.85,
    supersedable: false,
    rationale: "an event that happened; the event does not become false, it becomes less interesting",
  },
  SEMANTIC: {
    type: "SEMANTIC",
    halfLifeSeconds: 90 * DAY,
    weight: 1,
    supersedable: true,
    rationale: "a fact about the world; stable until superseded, which supersession handles rather than decay",
  },
  PROCEDURAL: {
    type: "PROCEDURAL",
    halfLifeSeconds: 180 * DAY,
    weight: 1,
    supersedable: true,
    rationale: "a how-to; a runbook from last year is often still right, and dropping it is worse",
  },
  CONSTRAINT: {
    type: "CONSTRAINT",
    halfLifeSeconds: null,
    weight: 1.2,
    supersedable: false,
    rationale: "a rule that must hold; a rule that fades is a rule that silently stops being enforced",
  },
  PORTRAIT: {
    type: "PORTRAIT",
    halfLifeSeconds: 365 * DAY,
    weight: 1,
    supersedable: true,
    rationale: "a stable fact about a person or project; being wrong about it is socially costly",
  },
};

/** The type a memory has, defaulting to SEMANTIC when it predates typing. */
export function typeOf(node: MemoryNode): MemoryType {
  // THE GUARDRAIL FLAG WINS, and it is checked FIRST. An earlier version read the stored type first, so a row
  // with `memory_type = 'SEMANTIC'` and `is_guardrail = 1` resolved as a fact -- meaning a rule would decay,
  // be supersedable, and be reported in the wrong block. The two fields disagreeing is a writer bug; resolving
  // it in favour of the flag is the only direction that cannot silently stop enforcing a rule.
  if (node.is_guardrail) return "CONSTRAINT";

  const explicit = (node as MemoryNode & { memory_type?: string }).memory_type;
  // Only the six own profile keys are valid; historical row strings must
  // not select inherited Object properties such as "constructor".
  if (explicit && Object.hasOwn(TYPE_PROFILES, explicit)) return explicit as MemoryType;
  return "SEMANTIC";
}

export function profileOf(node: MemoryNode): TypeProfile {
  return TYPE_PROFILES[typeOf(node)];
}

/**
 * The decay factor this type applies at an age.
 *
 * `null` half-life returns exactly 1: a constraint does not decay, and returning 0.9999 for a very old rule
 * would let it fall below a threshold eventually, which is the failure the type exists to prevent.
 */
export function decayFor(node: MemoryNode, ageSeconds: number): number {
  const profile = profileOf(node);
  if (profile.halfLifeSeconds === null) return 1;
  if (ageSeconds <= 0) return 1;
  return Math.pow(0.5, ageSeconds / profile.halfLifeSeconds);
}

/**
 * Effective activity: the node's own activity, decayed and weighted by its type.
 *
 * NOT THE FUNCTION THE SOLVER USES, AND THE TWO DISAGREE. Measured: for a CONSTRAINT at thirty days this returns
 * `alpha * 1 * 1.2 = 0.72`, while `tc-synppr.ts`'s `decayWeight` returns `alpha = 0.60`. For a WORKING fact this
 * returns 0 at the floor while the solver returns 0.09 and keeps the fact findable.
 *
 * `decayWeight` is authoritative: it is what the ranking actually reads, and it deliberately keeps a floor so an
 * old working note stays findable rather than vanishing. This function is a typed WEIGHT for a caller that wants
 * one -- it is used by the type tests and by nothing in the retrieval path.
 *
 * Kept rather than deleted because removing it would leave `decayFor` with no consumer at all, and the type
 * profiles' `weight` multiplier (CONSTRAINT 1.2, WORKING 0.6) would then be unreachable. Kept with this warning
 * because a future reader who reached for "the decay function in memory-types" would otherwise get numbers that do
 * not match the ranking and conclude the ranking was broken.
 */

export function typedActivity(node: MemoryNode, ageSeconds: number): number {
  return node.alpha * decayFor(node, ageSeconds) * profileOf(node).weight;
}

// ---------------------------------------------------------------------------- classification

export interface Classification {
  type: MemoryType;
  confidence: "high" | "medium" | "low";
  /** Which rule decided, so a misclassification is diagnosable. */
  because: string;
}

/** Imperatives that begin a procedure: a numbered list, or a sequence marker. */
const PROCEDURE_MARKERS = [
  /\b(?:first|then|next|finally|lastly)\b/i,
  /\bstep\s+\d/i,
  /^\s*\d+[.)]\s/,
  /\b(?:run|execute|invoke|call)\s+\w+\s+(?:then|and then|after)\b/i,
  /\b(?:to|in order to)\s+(?:deploy|roll\s?back|migrate|restore|rotate)\b[\s\S]{20,}/i,
];

/** Prohibitions. Deliberately narrow: "must not" and "never" are the shapes that mean a rule. */
const CONSTRAINT_MARKERS = [
  /\bnever\b/i,
  /\bmust\s+not\b/i,
  /\b(?:may|shall)\s+not\b/i,
  /\bis\s+(?:forbidden|prohibited|disallowed)\b/i,
  /\b(?:forbid|deny)\s*:/i,
  /\brequires?\b.*\bbefore\b/i,
];

/** Past-tense event reports. */
const EPISODIC_MARKERS = [
  /\b(?:yesterday|last\s+(?:night|week|month)|this\s+morning|earlier\s+today)\b/i,
  /\b(?:deployed|released|rolled\s?back|restarted|failed|spiked|broke|migrated)\b\s+(?:at|on|to)\b/i,
  /\bwe\s+(?:deployed|released|restarted|migrated|rolled)\b/i,
  /\b(?:incident|outage|postmortem)\b/i,
];

/** Stable attributes of a person or project. */
const PORTRAIT_MARKERS = [
  /\b(?:prefers?|likes?|dislikes?|always\s+uses?|never\s+uses?)\b/i,
  /\b(?:owns?|maintains?|is\s+responsible\s+for)\b/i,
  /\b(?:works?\s+(?:in|on)|based\s+in|timezone)\b/i,
];

/** Current-task scratch state. */
const WORKING_MARKERS = [
  /\b(?:currently|right\s+now|at\s+the\s+moment|in\s+progress|todo|wip)\b/i,
  /\b(?:working\s+on|debugging|investigating)\b/i,
];

/**
 * Classify a memory by the shape of its text.
 *
 * ORDER IS BY COST OF BEING WRONG, not by likelihood. CONSTRAINT is checked first and only on its own narrow
 * markers, because promoting a fact to a rule is the mistake with a destructive failure mode: the engine would
 * then refuse a legitimate action on the strength of a sentence nobody meant as policy. Getting WORKING wrong
 * costs a fact that ages too fast; getting CONSTRAINT wrong costs a blocked deployment.
 */
export function classifyMemory(content: string, options: { is_guardrail?: boolean } = {}): Classification {
  const text = String(content ?? "").trim();
  if (text.length === 0) {
    return { type: "SEMANTIC", confidence: "low", because: "empty content; defaulting to a fact" };
  }

  // A declared guardrail is a constraint regardless of its prose: the writer said so.
  if (options.is_guardrail) {
    return { type: "CONSTRAINT", confidence: "high", because: "declared as a guardrail" };
  }

  for (const pattern of CONSTRAINT_MARKERS) {
    if (pattern.test(text)) {
      return { type: "CONSTRAINT", confidence: "high", because: `prohibition shape: ${pattern.source}` };
    }
  }

  // A procedure needs a sequence, not merely an imperative: "deploy the service" is a fact about what one does,
  // while "first X, then Y" is a runbook.
  let procedureHits = 0;
  for (const pattern of PROCEDURE_MARKERS) if (pattern.test(text)) procedureHits++;
  if (procedureHits >= 1 && /\b(?:first|then|next|step|\d+[.)])\b/i.test(text)) {
    return {
      type: "PROCEDURAL",
      confidence: procedureHits >= 2 ? "high" : "medium",
      because: `${procedureHits} sequencing marker(s)`,
    };
  }

  for (const pattern of EPISODIC_MARKERS) {
    if (pattern.test(text)) {
      return { type: "EPISODIC", confidence: "medium", because: `event shape: ${pattern.source}` };
    }
  }

  for (const pattern of PORTRAIT_MARKERS) {
    if (pattern.test(text)) {
      return { type: "PORTRAIT", confidence: "medium", because: `attribute shape: ${pattern.source}` };
    }
  }

  for (const pattern of WORKING_MARKERS) {
    if (pattern.test(text)) {
      return { type: "WORKING", confidence: "medium", because: `scratch-state shape: ${pattern.source}` };
    }
  }

  return { type: "SEMANTIC", confidence: "low", because: "no structural marker; defaulting to a fact" };
}

// ---------------------------------------------------------------------------- lifecycle rules

export interface LifecycleDecision {
  type: MemoryType;
  /** Whether the store should keep this fact forever. */
  permanent: boolean;
  /** Seconds after which the fact's activity has halved this many times. Informational, not a deletion time. */
  halfLifeSeconds: number | null;
  /** Whether a newer fact on the same subject may supersede this one. */
  supersedable: boolean;
  rationale: string;
}

export function lifecycleOf(node: MemoryNode): LifecycleDecision {
  const profile = profileOf(node);
  return {
    type: profile.type,
    permanent: profile.halfLifeSeconds === null,
    halfLifeSeconds: profile.halfLifeSeconds,
    supersedable: profile.supersedable,
    rationale: profile.rationale,
  };
}

/**
 * Whether a supersession would violate the target's type.
 *
 * This is the one rule that has to be enforced rather than merely reported: a CONSTRAINT that is superseded is a
 * rule that stops being enforced, and the store would have recorded the act as ordinary maintenance. An EPISODIC
 * fact is historical, so replacing it would rewrite what happened.
 */
export function canSupersede(target: MemoryNode, replacement: MemoryNode): { allowed: boolean; reason: string } {
  const targetProfile = profileOf(target);
  if (targetProfile.type === "CONSTRAINT") {
    return {
      allowed: false,
      reason:
        "a CONSTRAINT may not be superseded: replacing a rule silently stops enforcing it. Invalidate it explicitly, which is an auditable act.",
    };
  }
  if (targetProfile.type === "EPISODIC") {
    return {
      allowed: false,
      reason: "an EPISODIC fact is what happened; a newer event does not make the older one false",
    };
  }
  return {
    allowed: true,
    reason: `a ${targetProfile.type} may be superseded by ${profileOf(replacement).type}`,
  };
}

/**
 * Group nodes by type, for the Inspector's type view and for a caller asking what the store holds.
 */
export function byType(nodes: Iterable<MemoryNode>): Record<MemoryType, MemoryNode[]> {
  const out: Record<MemoryType, MemoryNode[]> = {
    WORKING: [], EPISODIC: [], SEMANTIC: [], PROCEDURAL: [], CONSTRAINT: [], PORTRAIT: [],
  };
  for (const node of nodes) out[typeOf(node)].push(node);
  for (const list of Object.values(out)) list.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * The type's token cost hint: how much of a context budget a type's facts deserve.
 *
 * Reported rather than enforced. The compiler's reservation is by role (guardrail against fact), and adding a
 * second reservation dimension would make the budget arithmetic impossible to reason about.
 */
export function budgetShare(type: MemoryType): number {
  switch (type) {
    case "CONSTRAINT": return 0.4;
    case "SEMANTIC": return 0.3;
    case "PROCEDURAL": return 0.15;
    case "PORTRAIT": return 0.1;
    case "EPISODIC": return 0.05;
    case "WORKING": return 0.0;
  }
}

/** Tokens in the text, for a caller that wants a cheap size estimate per type. */
export function tokenCount(content: string): number {
  return lexicalTokens(content).length;
}
