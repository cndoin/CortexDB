/**
 * Fact and entity conflict governance (module 12).
 *
 * WHAT WAS WRONG. The previous conflict check grouped memories by `topic` and reported every pair whose
 * validity intervals overlapped. Two facts sharing a topic are not contradictory: "the timeout is thirty
 * seconds" and "the retry limit is three" both live in `topic = billing` and are both true. That
 * produced a conflict report an operator cannot act on, and an unactionable report is worse than none --
 * it trains the operator to dismiss the panel, so the real contradiction is dismissed too.
 *
 * WHAT A CONFLICT IS. Two live assertions about the SAME SUBJECT that cannot both be true:
 *
 *   same subject    the same entity and the same attribute. "billing service's timeout" is one subject;
 *                   "billing service's retry limit" is a different one, however close their topics are.
 *   both asserted   each may be believed by someone. An expired or future-dated fact does not contradict
 *                   anything (the temporal module already refuses to rank it).
 *   cannot coexist  the VALUES differ in a way that admits no interpretation under which both hold.
 *
 * HOW SUBJECT AND VALUE ARE RECOVERED. There is no schema for this and inventing one would make the
 * feature useless for the text people actually store. What exists is a narrow, stated pattern set:
 *
 *   <entity> <attribute> is <value>            "the billing timeout is thirty seconds"
 *   <entity> <attribute> is <value>, not <v>   handled as a plain value with a negation
 *   <entity> <attribute>: <value>              a log or config line
 *
 * Anything that does not match is reported as `undecided` rather than guessed at. That is the honest
 * split, and it is why `ConflictReport.undecided` exists: an extractor that silently drops the 60% it
 * cannot parse looks like a clean corpus.
 *
 * NEGATION IS A SEPARATE SIGNAL. "the cache is enabled" and "the cache is not enabled" are the same
 * subject and values that differ only by a negation, which is the most common real contradiction and the
 * one a purely lexical differ-check would report as a mere value change. Polarity is tracked per
 * assertion so `conflictKind` can name it.
 *
 * NUMBERS ARE COMPARED AS NUMBERS. "the timeout is 30 seconds" against "the timeout is 300 seconds" is a
 * real contradiction; against "the timeout is 30 s" it is not. Unit aliases are normalised for exactly
 * the units that appear in operations text, and an unknown unit makes the comparison undecided rather
 * than wrong.
 *
 * NO AUTOMATIC RESOLUTION. `suggestResolution` proposes; nothing merges, deletes or invalidates on its
 * own. Two live contradictory facts usually mean one of them is right and the record of the other is
 * evidence about how the system drifted, so destroying either without a human is a data-loss bug wearing
 * a housekeeping hat.
 */

import { lexicalTokens, porterStem } from "./text.js";
import { intervalOf, intersectIntervals, isFutureDated, toMillis } from "./temporal.js";
import type { MemoryNode } from "./types.js";

export type ConflictKind =
  /** Same subject, different value: thirty seconds against ninety seconds. */
  | "value"
  /** Same subject, opposite polarity: "is enabled" against "is not enabled". */
  | "polarity"
  /** Same subject, one from the user and one inferred, values incompatible. */
  | "authority"
  /** The extractor could not decide; reported so it is not silently dropped. */
  | "undecided";

export type ConflictSeverity =
  /** Both are live, same subject, values incompatible. Retrieval can answer either. */
  | "critical"
  /** Both are live but only one is trusted, or the subject match is partial. */
  | "warning"
  /** Overlapping validity with no detectable contradiction -- reported, not escalated. */
  | "info";

export interface Assertion {
  nodeId: string;
  /** Normalised subject: entity + attribute, stemmed. */
  subject: string;
  /** Raw attribute name, for messages. */
  attribute: string;
  /** Normalised value, for comparison. */
  value: string;
  /** Numeric value when the value parsed as a measurement. */
  numeric?: { amount: number; unit: string };
  /** True when the assertion is negated. */
  negated: boolean;
  authority: "USER_STATED" | "AI_INFERRED" | "UNKNOWN";
  /** The text the assertion was recovered from. */
  text: string;
}

export interface Conflict {
  kind: ConflictKind;
  severity: ConflictSeverity;
  subject: string;
  left: Assertion;
  right: Assertion;
  overlap_start: string;
  overlap_end: string | null;
  /** What makes these two incompatible, in one clause. */
  because: string;
  /** A proposed resolution. Never applied automatically. */
  suggestion: ResolutionSuggestion;
}

export interface ResolutionSuggestion {
  action: "keep-left" | "keep-right" | "keep-both-annotated" | "ask-user";
  /** Which node to keep, when the action names one. */
  keep?: string;
  /** Why this action, and what evidence supports it. */
  rationale: string;
  /**
   * Confidence in the SUGGESTION, not in the conflict.
   *
   * A suggestion resting on authority alone is weaker than one resting on authority and a later
   * assertion, and the difference is reported so an operator can triage.
   */
  confidence: number;
}

export interface ConflictReport {
  conflicts: Conflict[];
  /** Live pairs that overlap in time but were not shown to contradict. */
  undecided: { left: string; right: string; subject: string | null; reason: string }[];
  /** Nodes whose text yielded no assertion at all. */
  unparsed: string[];
  /** Counts by severity, so a caller can gate on "no critical conflicts" cheaply. */
  counts: Record<ConflictSeverity, number>;
  /** How many nodes were examined. */
  examined: number;
}

// ---------------------------------------------------------------------------- extraction

/** Unit aliases, per dimension. An unknown unit leaves the comparison undecided. */
const UNITS: Record<string, { dimension: string; scale: number }> = {
  ms: { dimension: "duration", scale: 0.001 },
  millisecond: { dimension: "duration", scale: 0.001 },
  milliseconds: { dimension: "duration", scale: 0.001 },
  s: { dimension: "duration", scale: 1 },
  sec: { dimension: "duration", scale: 1 },
  secs: { dimension: "duration", scale: 1 },
  second: { dimension: "duration", scale: 1 },
  seconds: { dimension: "duration", scale: 1 },
  m: { dimension: "duration", scale: 60 },
  min: { dimension: "duration", scale: 60 },
  mins: { dimension: "duration", scale: 60 },
  minute: { dimension: "duration", scale: 60 },
  minutes: { dimension: "duration", scale: 60 },
  h: { dimension: "duration", scale: 3_600 },
  hr: { dimension: "duration", scale: 3_600 },
  hrs: { dimension: "duration", scale: 3_600 },
  hour: { dimension: "duration", scale: 3_600 },
  hours: { dimension: "duration", scale: 3_600 },
  d: { dimension: "duration", scale: 86_400 },
  day: { dimension: "duration", scale: 86_400 },
  days: { dimension: "duration", scale: 86_400 },
  b: { dimension: "bytes", scale: 1 },
  byte: { dimension: "bytes", scale: 1 },
  bytes: { dimension: "bytes", scale: 1 },
  kb: { dimension: "bytes", scale: 1_024 },
  mb: { dimension: "bytes", scale: 1_048_576 },
  gb: { dimension: "bytes", scale: 1_073_741_824 },
  tb: { dimension: "bytes", scale: 1_099_511_627_776 },
  "%": { dimension: "percent", scale: 1 },
  percent: { dimension: "percent", scale: 1 },
};

/** Split a value into words for comparison, keeping single-character tokens and digits. */
function valueTokens(value: string): string[] {
  // NOT lexicalTokens(), and this is the whole reason this helper exists.
  //
  // `lexicalTokens` matches `[a-z0-9]{2,}`, so it silently drops `not` (3 chars, fine) but also drops
  // every single character: the `s` in "30 s", the `3` in "the replicas is 3". A value of "3" became the
  // empty string, and then "the replicas is 3" and "the replicas is 5" compared as the SAME value and the
  // contradiction was never reported. A tokenizer tuned for search relevance is the wrong tool for
  // reading a value.
  return value
    .toLowerCase()
    .normalize("NFKC")
    .match(/-?\d+(?:[.-][a-z0-9]+)*(?:[a-z%]+)?|[a-z0-9%]+(?:[.-][a-z0-9]+)*|[\p{Script=Han}]+/gu) ?? [];
}

/** Recognised words for the negation signal. */
const NEGATIONS = new Set([
  "not", "no", "never", "cannot", "cant", "isnt", "arent", "wasnt", "werent", "doesnt", "dont", "didnt",
  "without", "none", "disabled", "false", "off", "forbidden", "prohibited", "disallowed",
]);

/** Words that carry no subject: articles, prepositions, and the copula itself. */
const STOP = new Set([
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "being", "of", "to", "for", "in", "on",
  "at", "by", "with", "and", "or", "it", "its", "this", "that", "these", "those", "we", "you", "they",
  "our", "their", "has", "have", "had", "will", "would", "should", "must", "can", "could", "may",
  "might", "now", "currently", "still", "also", "just", "only", "very", "than", "then", "there",
]);

interface PatternMatch {
  entity: string;
  attribute: string;
  value: string;
  /** True when the copula was immediately followed by "not". */
  negated: boolean;
}

/**
 * Recover an assertion from one memory's text.
 *
 * The patterns are tried in order and the FIRST match wins, because a later pattern that matched a
 * substring of an earlier subject would produce a different subject for the same sentence on different
 * runs. Determinism here matters more than coverage: a conflict report that changes between runs is not
 * a report.
 */
export function extractAssertion(node: MemoryNode): Assertion | null {
  return readAssertion(node);
}

function entityKey(name: string) {
  return name.normalize("NFKC").trim().toLowerCase().replace(/[\s_]+/g, " ");
}

export class EntityDirectoryError extends Error {}

/** Request-local, explicit identities. No fuzzy alias inference or persistent edits. */
export function entityDirectory(input: unknown) {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || !input.length || input.length > 100) throw new EntityDirectoryError("entities requires 1 to 100 records");
  const directory = new Map<string, string>();
  const ids = new Set<string>();
  for (const record of input) {
    const { id, aliases } = record ?? {};
    if (typeof id !== "string" || !/^[a-zA-Z0-9.-]{1,80}$/.test(id) || ids.has(entityKey(id))) {
      throw new EntityDirectoryError("Each entity requires a unique identifier");
    }
    ids.add(entityKey(id));
    if (!Array.isArray(aliases) || aliases.length > 32) throw new EntityDirectoryError("Expected up to 32 aliases per entity");
    for (const name of [id, ...aliases]) {
      if (typeof name !== "string" || name.length > 128 || !entityKey(name)) throw new EntityDirectoryError("Invalid entity alias");
      const key = entityKey(name);
      if (directory.has(key) && directory.get(key) !== id) throw new EntityDirectoryError("Ambiguous entity alias");
      directory.set(key, id);
    }
  }
  return directory;
}

function readAssertion(node: MemoryNode, directory?: Map<string, string>): Assertion | null {
  // A single sentence, because a paragraph may contain several assertions and picking one out of it
  // would attribute the wrong value to the subject.
  const firstSentence = node.content.split(/(?<=[.!?])\s+|[。！？]/)[0]?.trim() ?? node.content.trim();
  if (firstSentence.length === 0) return null;

  const match = matchPattern(firstSentence, node.topic);
  if (!match) return null;

  const tokens = valueTokens(match.attribute);
  const entityTokens = valueTokens(match.entity);
  if (tokens.length === 0) return null;

  // The copula pattern already decided polarity; the value-level check remains as a safety net for the
  // colon form and for values like "disabled" that carry their own negation.
  const stripped = stripNegation(match.value);
  const version = /^(?:version|版本|版本号)$/i.test(match.attribute);
  const negated = match.negated || valueTokens(match.value).some((token) => NEGATIONS.has(token));

  return {
    nodeId: node.id,
    subject: directory
      ? JSON.stringify([directory.get(entityKey(match.entity)) ?? entityKey(match.entity), normaliseSubject(tokens)])
      : normaliseSubject([...entityTokens, ...tokens]),
    attribute: match.attribute.toLowerCase(),
    // The negation is removed from the value before comparison. Leaving it in made
    // "the cache is enabled" compare as value `enabl` against `enabl not`, which is a plain value
    // difference -- so the polarity branch, the one that names the most common real contradiction,
    // could never fire. Polarity is carried by the `negated` flag and by nothing else.
    value: version ? stripped : normaliseValue(stripped),
    numeric: version ? undefined : parseMeasurement(stripped),
    negated,
    authority: node.source_authority === "USER_STATED" || node.source_authority === "AI_INFERRED"
      ? node.source_authority
      : "UNKNOWN",
    text: firstSentence,
  };
}

/** Remove negation tokens from a value, so polarity is compared separately from content. */
function stripNegation(value: string): string {
  return valueTokens(value)
    .filter((token) => !NEGATIONS.has(token))
    .join(" ");
}

function translateUnit(value: string): string {
  const units: Record<string, string> = { 毫秒: "ms", 秒: "s", 分钟: "min", 小时: "h", 天: "d", 字节: "bytes" };
  return value.normalize("NFKC").trim().replace(/^(-?\d+(?:\.\d+)?)\s*(毫秒|秒|分钟|小时|天|字节)$/,
    (_, number, unit) => number + " " + units[unit]);
}

/** Preserve names, word order and version labels when comparing short answers.
 * Reuse the conflict engine's unit conversions for actual measurements. */
export function answerValueKey(value: string): string {
  const normalized = translateUnit(value).toLowerCase().replace(/\s+/g, " ");
  const numeric = parseMeasurement(normalized);
  return numeric && numeric.unit !== "number" && !numeric.unit.startsWith("unknown:")
    ? JSON.stringify([numeric.unit, numeric.amount])
    : normalized;
}

function matchPattern(sentence: string, topicFallback?: string): PatternMatch | null {
  // Explicit configuration statements only. Keep free-form Chinese prose unparsed.
  const config = /^([\p{L}\d._-]{1,80}?)(?:的|\s+)?(超时时间|超时|版本号|版本|副本数|端口|容量|延迟|状态)\s*(不是|是|为|[:：])\s*(.+)$/u.exec(sentence);
  if (config) {
    const attributes: Record<string, string> = {
      超时时间: "timeout", 超时: "timeout", 版本号: "version", 版本: "version", 副本数: "replicas",
      端口: "port", 容量: "capacity", 延迟: "latency", 状态: "status",
    };
    const value = translateUnit(config[4]);
    return { entity: config[1], attribute: attributes[config[2]], value, negated: config[3] === "不是" };
  }
  // "<entity> <attribute> is <value>" and "<entity> <attribute> is not <value>".
  //
  // The "not" is part of the value side of the copula, not of the subject, and it is CAPTURED so polarity
  // does not have to be re-derived from the value string. An earlier version accepted `(is|are|...)` only,
  // so "the cache is not enabled" failed to parse at all: a corpus of negated facts was reported as
  // entirely conflict-free, which is a false clean report and worse than a false conflict.
  const copula = /^(?:(?:the|a|an)\s+)?(.+?)\s+(is|are|was|were|equals?|defaults?\s+to)\s+(not\s+)?(.+)$/i.exec(sentence);
  if (copula) {
    const subjectPhrase = copula[1].trim();
    const negated = copula[3] !== undefined;
    const value = copula[4].trim();
    const split = splitSubject(subjectPhrase, topicFallback);
    if (split) return { entity: split.entity, attribute: split.attribute, value, negated };
  }

  // "<entity> <attribute>: <value>" -- config lines and log summaries.
  const colon = /^(?:(?:the|a|an)\s+)?(.+?):\s*(.+)$/i.exec(sentence);
  if (colon) {
    const split = splitSubject(colon[1].trim(), topicFallback);
    const value = colon[2].trim();
    if (split) {
      const negated = valueTokens(value).some((token) => NEGATIONS.has(token));
      return { entity: split.entity, attribute: split.attribute, value, negated };
    }
  }

  return null;
}

/**
 * Split a subject phrase into entity and attribute.
 *
 * The LAST token is the attribute and everything before it is the entity, which is the right reading for
 * "billing service timeout" and for "ledger writer lock".
 *
 * `topicFallback` is used when the phrase has only one token. A memory stored under `topic = "billing"`
 * with the text "the timeout is 90 seconds" IS an assertion about the billing timeout, and refusing to
 * parse it made a whole class of rows invisible to the conflict check. The fallback is the node's own
 * topic, which the writer supplied as the subject, so this is reading a declared fact rather than
 * guessing one. A node with no topic still yields no assertion.
 */
function splitSubject(phrase: string, topicFallback?: string): { entity: string; attribute: string } | null {
  const tokens = phrase
    .toLowerCase()
    .split(/[\s_]+/)
    .map((token) => token.replace(/[^a-z0-9.\-%]+$/g, ""))
    .filter((token) => token.length > 0 && !STOP.has(token));

  if (tokens.length >= 2) return { entity: tokens.slice(0, -1).join(" "), attribute: tokens[tokens.length - 1] };
  if (tokens.length === 1 && topicFallback && topicFallback.trim().length > 0) {
    return { entity: topicFallback.trim().toLowerCase(), attribute: tokens[0] };
  }
  return null;
}

function normaliseSubject(tokens: string[]): string {
  return tokens
    .filter((token) => !STOP.has(token))
    .map((token) => porterStem(token))
    .join(" ");
}

/**
 * Normalise a value for comparison, keeping numbers apart from words.
 *
 * A measurement becomes `<dimension>:<canonical amount>` so "30 s" and "thirty" do not compare as
 * unrelated strings. "thirty" is deliberately NOT converted: a word-number parser would need to handle
 * "one hundred and twenty", and getting that wrong silently is worse than reporting the pair as
 * undecided.
 */
function normaliseValue(value: string): string {
  const numeric = parseMeasurement(value);
  if (numeric) return `${numeric.unit}:${numeric.amount}`;
  return valueTokens(value)
    .filter((token) => !STOP.has(token))
    .map((token) => porterStem(token))
    .sort()
    .join(" ");
}

function parseMeasurement(value: string): { amount: number; unit: string } | undefined {
  const match = /^(-?\d+(?:\.\d+)?)\s*([a-z%]+)?$/i.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return undefined;

  const rawUnit = (match[2] ?? "").toLowerCase();
  if (rawUnit === "") {
    // A bare number is its own dimension. Comparing 30 with "30 seconds" then reports "different
    // dimensions", which is a deliberate refusal rather than a guess -- but comparing 30 with 90 is still
    // a contradiction, which is the case that matters.
    return { amount, unit: "number" };
  }

  const unit = Object.hasOwn(UNITS, rawUnit) ? UNITS[rawUnit] : undefined;
  if (!unit) {
    // An unknown unit is kept distinct rather than assumed compatible.
    return { amount, unit: `unknown:${rawUnit}` };
  }
  return { amount: amount * unit.scale, unit: unit.dimension };
}

// ---------------------------------------------------------------------------- comparison

/**
 * Whether two values can both be true.
 *
 * Returns true only when they are the SAME value expressed differently. Anything the comparison cannot
 * decide returns false with a reason, so the caller can choose to report it as undecided rather than
 * inventing a verdict.
 */
export function valuesCompatible(
  left: Assertion,
  right: Assertion,
): { compatible: boolean; reason: string } {
  // Polarity is settled first: same value with opposite polarity is a contradiction, and different
  // values with opposite polarity is usually not about the same thing at all.
  if (left.negated !== right.negated) {
    if (left.value === right.value) {
      return { compatible: false, reason: "same value asserted with opposite polarity" };
    }
    return { compatible: true, reason: "different values with different polarity say nothing about each other" };
  }

  // NUMERIC FIRST, before the plain string comparison.
  //
  // The order matters: `value` is already normalised to `<dimension>:<amount>`, so "30 s" and "30000 ms"
  // both normalise to `duration:30` and the string branch would report "same value" without ever
  // reconciling a unit. Comparing the numbers first is what makes the reconciliation visible, and it is
  // also what catches the genuinely interesting case: `duration:30` against `duration:90`.
  if (left.numeric && right.numeric) {
    if (left.numeric.unit !== right.numeric.unit) {
      // "30 seconds" against "30 MB" is not a contradiction, it is two attributes that share a name.
      return { compatible: true, reason: `different dimensions (${left.numeric.unit} vs ${right.numeric.unit})` };
    }
    if (left.numeric.amount === right.numeric.amount) {
      return { compatible: true, reason: "same measurement in different units" };
    }
    return {
      compatible: false,
      reason: `${left.numeric.amount}${left.numeric.unit} against ${right.numeric.amount}${right.numeric.unit}`,
    };
  }

  if (left.value === right.value) {
    return { compatible: true, reason: "same value" };
  }

  if (left.numeric !== undefined || right.numeric !== undefined) {
    return { compatible: true, reason: "one value is a measurement and the other is not; no verdict" };
  }

  return { compatible: false, reason: "different values for the same subject" };
}

/**
 * Detect conflicts across a set of nodes.
 *
 * Only LIVE assertions are compared: an expired fact does not contradict a current one, because it is
 * not being asserted about the present. `includeClosed` exists for auditing a history, and it reports
 * `info` rather than `critical` for anything not currently true.
 */
export function detectFactConflicts(
  nodes: MemoryNode[],
  reference: number,
  options: { includeClosed?: boolean; entities?: unknown } = {},
): ConflictReport {
  const directory = entityDirectory(options.entities);
  const assertions: Assertion[] = [];
  const unparsed: string[] = [];

  for (const node of nodes) {
    const assertion = readAssertion(node, directory);
    if (!assertion) {
      unparsed.push(node.id);
      continue;
    }
    assertions.push(assertion);
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const bySubject = new Map<string, Assertion[]>();
  for (const assertion of assertions) {
    const list = bySubject.get(assertion.subject) ?? [];
    list.push(assertion);
    bySubject.set(assertion.subject, list);
  }

  const conflicts: Conflict[] = [];
  const undecided: ConflictReport["undecided"] = [];

  for (const [subject, list] of [...bySubject].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const left = list[i];
        const right = list[j];
        const leftNode = byId.get(left.nodeId)!;
        const rightNode = byId.get(right.nodeId)!;

        // Two assertions only interact where they were both in force.
        const overlap = intersectIntervals(intervalOf(leftNode), intervalOf(rightNode));
        if (overlap === null) continue;

        const leftLive = isCurrentlyTrue(leftNode, reference);
        const rightLive = isCurrentlyTrue(rightNode, reference);

        // ONLY LIVE ASSERTIONS ARE COMPARED, and an earlier version compared a live one against an expired
        // one and labelled the result `info`. That was still wrong: a 30-second timeout whose validity
        // ended, next to a current 90-second timeout, is a correctly recorded supersession, not a
        // governance problem. Reporting it as anything at all fills the report with the normal case.
        //
        // `includeClosed` exists for auditing a history, and then the pair is reported as `info` -- which
        // is what the severity means: true, retained, not an operator's problem.
        if (!leftLive || !rightLive) {
          if (!options.includeClosed) continue;
        }

        const verdict = valuesCompatible(left, right);
        if (verdict.compatible) {
          // Overlapping validity with compatible values: not a conflict, but worth reporting so an
          // operator can see that two memories assert the same thing.
          undecided.push({
            left: left.nodeId,
            right: right.nodeId,
            subject,
            reason: verdict.reason,
          });
          continue;
        }

        const bothLive = leftLive && rightLive;
        const kind: ConflictKind =
          left.negated !== right.negated
            ? "polarity"
            : left.authority !== right.authority && (left.authority === "UNKNOWN" || right.authority === "UNKNOWN")
              ? "undecided"
              : left.authority !== right.authority
                ? "authority"
                : "value";

        const severity: ConflictSeverity = !bothLive ? "info" : kind === "undecided" ? "warning" : "critical";
        conflicts.push({
          kind,
          severity,
          subject,
          left,
          right,
          overlap_start: new Date(overlap.start).toISOString(),
          overlap_end: overlap.end === null ? null : new Date(overlap.end).toISOString(),
          because: verdict.reason,
          suggestion: suggestResolution(left, right, leftNode, rightNode, bothLive, reference),
        });
      }
    }
  }

  const counts: Record<ConflictSeverity, number> = { critical: 0, warning: 0, info: 0 };
  for (const conflict of conflicts) counts[conflict.severity]++;

  return {
    conflicts: conflicts.sort((a, b) => {
      // Critical first, then by subject, so the report is readable top-down.
      const order: Record<ConflictSeverity, number> = { critical: 0, warning: 1, info: 2 };
      if (order[a.severity] !== order[b.severity]) return order[a.severity] - order[b.severity];
      return a.subject.localeCompare(b.subject);
    }),
    undecided,
    unparsed,
    counts,
    examined: nodes.length,
  };
}

/**
 * Whether an assertion is being asserted about the reference instant.
 *
 * ALL THREE CLOCKS ARE CHECKED, and the first version checked only two. It looked at `invalidated_at` and
 * at `valid_to` -- but a fixture that closes only `valid_to` and leaves `invalidated_at` null is a fact
 * whose validity ended and whose record was never explicitly retracted, which is exactly what a
 * historical import produces. The engine returns it as not-currently-true (`isTrueAt` consults both), so
 * treating it as live here reported a conflict between a fact and its own history.
 */
function isCurrentlyTrue(node: MemoryNode, reference: number): boolean {
  if (node.invalidated_at !== null) return false;
  if (isFutureDated(node, reference)) return false;
  const end = node.valid_to === null ? null : toMillis(node.valid_to);
  return end === null || end > reference;
}

/**
 * Propose a resolution. Never applied.
 *
 * The order of the rules is the order of trust in the evidence, and each rationale states which evidence
 * it used. A suggestion is deliberately allowed to be `ask-user`: a contradiction between two user-stated
 * facts about the same subject is a genuine disagreement in the source material, and choosing one would
 * be inventing a fact.
 */
export function suggestResolution(
  left: Assertion,
  right: Assertion,
  leftNode: MemoryNode,
  rightNode: MemoryNode,
  bothLive: boolean,
  reference = Date.now(),
): ResolutionSuggestion {
  if (!bothLive) {
    // One of them is not currently true, so the record is history rather than a contradiction.
    const leftLive = isCurrentlyTrue(leftNode, reference);
    const rightLive = isCurrentlyTrue(rightNode, reference);
    // Historic audits use the caller's reference, not the machine's wall clock.
    // If neither is current, choosing one as current would be a false suggestion.
    if (!leftLive && !rightLive) {
      return {
        action: "keep-both-annotated",
        rationale: "neither assertion is currently true at the requested instant; both are history and should be retained",
        confidence: 0.9,
      };
    }
    const live = leftLive ? left : right;
    return {
      action: "keep-both-annotated",
      rationale: "only one assertion is currently true; the other is history and both should be retained",
      confidence: 0.9,
      keep: live.nodeId,
    };
  }

  const leftStated = left.authority === "USER_STATED";
  const rightStated = right.authority === "USER_STATED";

  if (leftStated !== rightStated) {
    // Authority decides, and the rationale says so. This is the one case where a machine can pick
    // without inventing anything: one value is what the user said and the other is what a model guessed.
    const keep = leftStated ? left : right;
    const drop = leftStated ? right : left;
    return {
      action: leftStated ? "keep-left" : "keep-right",
      keep: keep.nodeId,
      rationale: `${keep.nodeId} is user-stated and ${drop.nodeId} is model-inferred`,
      confidence: 0.75,
    };
  }

  // Same authority: the later assertion is the better bet, because a fact asserted later is usually a
  // correction. "Usually" is why the confidence is 0.55 and why the action is annotated rather than a
  // merge: if both are user-stated, the disagreement is in the source and a human has to settle it.
  const leftAt = toMillis(leftNode.recorded_at) ?? toMillis(leftNode.valid_from) ?? 0;
  const rightAt = toMillis(rightNode.recorded_at) ?? toMillis(rightNode.valid_from) ?? 0;

  if (leftStated && rightStated) {
    return {
      action: "ask-user",
      rationale:
        "both assertions are user-stated and incompatible, so the disagreement is in the source material rather than in the engine",
      confidence: 0.2,
    };
  }

  return {
    action: "keep-both-annotated",
    ...(leftAt !== rightAt && { keep: leftAt > rightAt ? left.nodeId : right.nodeId }),
    rationale:
      leftAt === rightAt
        ? "same instantaneous assertion time and the same (inferred) authority; neither can be preferred"
        : `${leftAt >= rightAt ? left.nodeId : right.nodeId} was asserted later, which is usually the correction`,
    confidence: leftAt === rightAt ? 0.3 : 0.55,
  };
}

// ---------------------------------------------------------------------------- entity identity

/**
 * Whether two surface forms name the same entity.
 *
 * Module 12 asks for entity ids, aliases and merging, and merging two entities because their names look
 * alike is the fastest way to corrupt a corpus. So this returns a VERDICT with its reason, and the only
 * verdicts that are automatic are the ones that cannot be wrong:
 *
 *   SAME      identical after normalisation, or one is a declared alias of the other
 *   DIFFERENT clearly different names with no shared structure
 *   UNDECIDED similar strings whose relation cannot be established from text (`billing` / `billings`)
 *
 * `billing` and `billings` is the motivating case: an English stemmer folds them, and a service named
 * `billing` next to a service named `billings` is a real possibility in a multi-tenant system, so the
 * engine must not merge them on a stem alone.
 */
export type EntityVerdict = "same" | "different" | "undecided";

export function sameEntity(
  left: string,
  right: string,
  aliases: { from: string; to: string }[] = [],
): { verdict: EntityVerdict; reason: string } {
  const normalise = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  const a = normalise(left);
  const b = normalise(right);

  if (a.length === 0 || b.length === 0) return { verdict: "undecided", reason: "one name is empty after normalisation" };
  if (a === b) return { verdict: "same", reason: "identical after normalisation" };

  // A declared alias is evidence, not a guess.
  const aliasOf = (x: string, y: string) =>
    aliases.some((alias) => normalise(alias.from) === x && normalise(alias.to) === y) ||
    aliases.some((alias) => normalise(alias.from) === y && normalise(alias.to) === x);
  if (aliasOf(a, b)) return { verdict: "same", reason: "declared alias" };

  // A name that is a prefix of the other with a separator is the same entity in a different namespace:
  // "billing" and "billing-svc" name the billing service, "billing" and "billing-eu" might not.
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (longer.startsWith(`${shorter}-`)) {
    const suffix = longer.slice(shorter.length + 1);
    // A region or environment suffix is a DIFFERENT instance. Only a generic-ish type suffix is weak
    // enough evidence to fold.
    if (/^(svc|service|api|worker|app|component|system|cluster|db|database|queue|topic)$/.test(suffix)) {
      return { verdict: "same", reason: `same entity with a type suffix ("${suffix}")` };
    }
    return {
      verdict: "undecided",
      reason: `"${longer}" extends "${shorter}" with "${suffix}", which may be a distinct instance`,
    };
  }

  // An INFLECTION difference is undecided, checked before stemming.
  //
  // Checking the stems was the first attempt and it missed the motivating case: "billing" keeps its full
  // form under the four-character guard (stripping "ing" would leave "bil"), while "billings" strips to
  // "bill", so the two stems differ and the verdict fell through to "different". The relation to test is
  // the surface one -- are these the same word in two grammatical numbers -- and the answer is
  // "probably, but a plural suffix on a service name can also be a distinct service".
  const [shorterName, longerName] = a.length <= b.length ? [a, b] : [b, a];
  if (
    longerName === `${shorterName}s` ||
    longerName === `${shorterName}es` ||
    (shorterName.endsWith("y") && longerName === `${shorterName.slice(0, -1)}ies`)
  ) {
    return {
      verdict: "undecided",
      reason: "names differ only by a plural inflection; a plural can also be a distinct service name",
    };
  }

  // A stem match is also undecided rather than same: the stemmer cannot tell an inflection from a
  // derived form ("deploy"/"deployment" name different things even though they share a stem).
  const stemA = a.split("-").map(porterStem).join("-");
  const stemB = b.split("-").map(porterStem).join("-");
  if (stemA === stemB) {
    return {
      verdict: "undecided",
      reason: "names share a stem; a stem match is not evidence of identity",
    };
  }

  return { verdict: "different", reason: "no shared structure after normalisation" };
}
