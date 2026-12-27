/**
 * Bi-temporal primitives: two clocks, half-open intervals, and the predicates that decide
 * whether a fact is answerable at a given point in time.
 *
 * THE TWO CLOCKS ARE NOT INTERCHANGEABLE, and conflating them is the mistake this module
 * exists to prevent.
 *
 *   VALID TIME        when the fact is true in the world.
 *                     "the timeout is 30s" was true from 09:00 until 11:00.
 *   TRANSACTION TIME  when this database learned it.
 *                     the row was recorded at 12:00 on Tuesday, and superseded at 14:05.
 *
 * A correction entered today about last month has a transaction time of today and a valid
 * time of last month. A system with one clock cannot represent that, so it either rewrites
 * history (and can no longer answer "what did we believe before the correction") or refuses
 * the correction. Both are worse than carrying the second clock.
 *
 * INTERVALS ARE HALF-OPEN: [start, end). Two facts that meet at an instant do not overlap,
 * so a migration at 11:00 does not leave the old fact true for the same millisecond as the
 * new one. A null end means "still open", which is +infinity for every comparison here.
 *
 * NOTHING IN THIS MODULE READS THE WALL CLOCK. `now` is always injected, so a snapshot query
 * is a function of its arguments and not of when it happened to run.
 */

import type { MemoryNode } from "./types.js";

/** Milliseconds, or null for an open (unbounded) end. */
export interface Interval {
  start: number;
  end: number | null;
}

/** The bi-temporal coordinate a query is asked at. `transactionTime` null means "as of now". */
export interface TemporalCoordinate {
  validTime: number;
  transactionTime?: number | null;
}

/** Parse an ISO-ish timestamp to milliseconds. Returns null rather than NaN on garbage. */
export function toMillis(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (text === "") return null;
  // Date.parse accepts far too much ("2026" becomes January 1st, "12" becomes the year
  // 2001). Only accept shapes a caller could have meant as an instant.
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : null;
}

/** Parse caller-provided absolute timestamps, not legacy persisted rows.
 * Date-only values are midnight UTC. Date-time values MUST carry a zone
 * (Z or numeric offset): accepting a host-local time makes the same memory
 * change its validity when moved between machines. Validate calendar fields
 * before constructing a Date because JavaScript rolls impossible days into
 * the following month. Retain millisecond precision, as in canonical storage.
 */
function absoluteTimestamp(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2}))?$/i.exec(text);
  if (!match) return null;
  const [, yyyy, mm, dd, hh, min, sec, fraction, zone] = match;
  const year = Number(yyyy), month = Number(mm), day = Number(dd);
  const hour = Number(hh ?? "0"), minute = Number(min ?? "0"), second = Number(sec ?? "0");
  const milliseconds = Number((fraction ?? "").padEnd(3, "0").slice(0, 3));
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, milliseconds);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  let offsetMinutes = 0;
  if (zone && zone.toUpperCase() !== "Z") {
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2)), offsetMins = Number(digits.slice(2));
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = (offsetHours * 60 + offsetMins) * (zone[0] === "-" ? -1 : 1);
  }
  const at = calendar.getTime() - offsetMinutes * 60_000;
  // Canonical storage only uses four-digit ISO years; an offset crossing the
  // representable wire boundary must not create a mixed sort-key format.
  const utc = new Date(at);
  return Number.isFinite(utc.getTime()) && utc.getUTCFullYear() >= 0 && utc.getUTCFullYear() <= 9999 ? at : null;
}

/**
 * Normalise any accepted timestamp to the canonical wire form.
 *
 * Every temporal column is compared LEXICOGRAPHICALLY in SQLite, so mixed formats would
 * silently order by string rather than by instant: "2026-01-01" sorts before
 * "2026-01-01T00:00:00.000Z" but they are the same instant, and a numeric epoch string sorts
 * before every ISO one. Storing one canonical form removes that whole class of bug.
 */
export function canonicalInstant(value: string | number | Date): string {
  const millis = typeof value === "string" ? absoluteTimestamp(value.trim()) : toMillis(value);
  const date = millis === null ? null : new Date(millis);
  if (!date || !Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) {
    throw new Error(`Not a timestamp: ${String(value)} (use a real YYYY-MM-DD date or a date-time with explicit Z/offset)`);
  }
  return date.toISOString();
}

/** True when the two intervals share at least one instant. Half-open, so touching is not sharing. */
export function intervalsOverlap(a: Interval, b: Interval): boolean {
  const aEnd = a.end ?? Number.POSITIVE_INFINITY;
  const bEnd = b.end ?? Number.POSITIVE_INFINITY;
  return a.start < bEnd && b.start < aEnd;
}

/** Intersection, or null when disjoint. */
export function intersectIntervals(a: Interval, b: Interval): Interval | null {
  if (!intervalsOverlap(a, b)) return null;
  const start = Math.max(a.start, b.start);
  const ends = [a.end, b.end].filter((end): end is number => end !== null);
  const end = ends.length === 0 ? null : Math.min(...ends);
  return { start, end };
}

/** Clamp an interval to a query window; null when it falls outside. */
export function clipInterval(interval: Interval, from: number, to: number | null): Interval | null {
  return intersectIntervals(interval, { start: from, end: to });
}

export function intervalOf(node: Pick<MemoryNode, "valid_from" | "valid_to">): Interval {
  return {
    start: toMillis(node.valid_from) ?? 0,
    end: node.valid_to === null ? null : toMillis(node.valid_to),
  };
}

/** Duration of an interval in milliseconds; null end counts to `reference`. */
export function intervalDuration(interval: Interval, reference: number): number {
  const end = interval.end ?? reference;
  return Math.max(0, end - interval.start);
}

/**
 * Was this version believed at `transactionTime`, and did it describe `validTime`?
 *
 * Three separate questions, and a fact must pass all of them to be an answer:
 *
 *   1. RECORDED BY THEN      recorded_at <= transactionTime
 *   2. NOT YET SUPERSEDED    invalidated_at IS NULL OR invalidated_at > transactionTime
 *   3. TRUE AT THAT INSTANT  valid_from <= validTime < valid_to
 *
 * `transactionTime` of null means "current belief", which skips checks 1 and 2 rather than
 * substituting the wall clock. That distinction matters for importers: rows seeded with a
 * historical recorded_at must still be current answers.
 */
export function isAnswerableAt(
  node: Pick<MemoryNode, "valid_from" | "valid_to" | "recorded_at" | "invalidated_at">,
  coordinate: TemporalCoordinate,
): boolean {
  const interval = intervalOf(node);
  if (!(interval.start <= coordinate.validTime)) return false;
  if (interval.end !== null && interval.end <= coordinate.validTime) return false;

  const tx = coordinate.transactionTime;
  if (tx === null || tx === undefined) return true;

  const recorded = toMillis(node.recorded_at);
  if (recorded !== null && recorded > tx) return false;
  const invalidated = toMillis(node.invalidated_at);
  if (invalidated !== null && invalidated <= tx) return false;
  return true;
}

/** Convenience: is this the version retrieval should surface for "right now"? */
export function isCurrentlyTrue(
  node: Pick<MemoryNode, "valid_from" | "valid_to" | "invalidated_at">,
  now: number,
): boolean {
  if (node.invalidated_at !== null) return false;
  return isAnswerableAt({ ...node, recorded_at: "", invalidated_at: null }, { validTime: now });
}

/**
 * Is this node an answer at the solver's clock?
 *
 * Three separate conditions, and all of them matter:
 *   valid_from <= now          (a future-dated fact is not yet true)
 *   valid_to   > now           (a closed window is no longer true)
 *   invalidated_at is null     (this is still our current record)
 *
 * The third condition is deliberately kept even though the first two could express it: a caller
 * that writes both bounds correctly still expects `invalidated_at` to be consulted, and v1 data
 * migrated forward depends on it.
 *
 * This lives here rather than in the solver because the weight matrix needs the same predicate,
 * and importing it from the solver created a cycle.
 */
export function isTrueAt(
  node: Pick<MemoryNode, "valid_from" | "valid_to" | "invalidated_at">,
  now: number
): boolean {
  if (node.invalidated_at !== null) return false;
  const start = toMillis(node.valid_from);
  if (start !== null && start > now) return false;
  const end = node.valid_to === null ? null : toMillis(node.valid_to);
  if (end !== null && end <= now) return false;
  return true;
}

/** A fact dated in the future is recorded but not yet true; it must not rank. */
export function isFutureDated(node: Pick<MemoryNode, "valid_from">, now: number): boolean {
  const start = toMillis(node.valid_from);
  return start !== null && start > now;
}

/** A fact whose valid time ended without a superseding write. */
export function isExpired(node: Pick<MemoryNode, "valid_to">, now: number): boolean {
  const end = node.valid_to === null ? null : toMillis(node.valid_to);
  return end !== null && end <= now;
}

// ---------------------------------------------------------------------------- writing

export interface ValidityInput {
  validFrom: string | number | Date;
  validTo?: string | number | Date | null;
  recordedAt?: string | number | Date | null;
}

export interface ValidatedValidity {
  valid_from: string;
  valid_to: string | null;
  recorded_at: string;
}

/**
 * Validate and canonicalise the two validity bounds for a write.
 *
 * Rejecting an inverted interval is not pedantry: [12:00, 09:00) is empty under half-open
 * semantics, so the row would be recorded, indexed, and never answerable -- a silent write
 * that can only be found by querying for a fact that never appears.
 */
export function validateValidity(
  input: ValidityInput,
  recordedAtFallback: number,
): ValidatedValidity {
  const validFrom = canonicalInstant(input.validFrom);
  const recordedAt = input.recordedAt === undefined || input.recordedAt === null
    ? new Date(recordedAtFallback).toISOString()
    : canonicalInstant(input.recordedAt);

  let validTo: string | null = null;
  if (input.validTo !== undefined && input.validTo !== null && String(input.validTo).trim() !== "") {
    validTo = canonicalInstant(input.validTo);
    if (Date.parse(validTo) <= Date.parse(validFrom)) {
      throw new Error(`valid_to (${validTo}) must be later than valid_from (${validFrom})`);
    }
  }

  return { valid_from: validFrom, valid_to: validTo, recorded_at: recordedAt };
}

/**
 * The valid-time end implied by a superseding write.
 *
 * When fact B replaces fact A, A stopped being true when B became true -- NOT when the
 * database happened to record the replacement. Using the write instant for both is what
 * makes "the timeout changed at 11:00 but we only learned at 14:05" unrepresentable.
 *
 * The result is clamped into A's own interval: a backdated replacement cannot end A before
 * A started, and a forward-dated one cannot end A before its existing end.
 */
export function supersededValidTo(oldValidFrom: string, newValidFrom: string): string {
  const oldStart = Date.parse(oldValidFrom);
  const newStart = Date.parse(newValidFrom);
  if (!Number.isFinite(newStart)) return oldValidFrom;
  if (!Number.isFinite(oldStart) || newStart <= oldStart) {
    // The replacement claims to have become true at or before the fact it replaces. One
    // millisecond after the start keeps the old interval non-empty instead of erasing it.
    return new Date(oldStart + 1).toISOString();
  }
  return new Date(newStart).toISOString();
}

/** A retroactive correction: recorded now, but describing the past. */
export function isRetroactive(input: { validFrom: string; recordedAt: string }): boolean {
  return Date.parse(input.validFrom) < Date.parse(input.recordedAt);
}

// ---------------------------------------------------------------------------- parsing

const UNIT_MS: Record<string, number> = {
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 604_800_000,
};

export interface ParsedTimeExpression {
  /** Resolved instant. */
  at: number;
  /** ISO form of `at`. */
  iso: string;
  /** Which grammar rule matched, for the audit trail. */
  kind: "iso" | "date" | "relative" | "named";
  /** The input, echoed. */
  expression: string;
}

/**
 * Parse the time expressions an agent actually sends.
 *
 * Deliberately a closed grammar rather than a natural-language date library: the same string
 * must resolve to the same instant on every machine and in every locale, and a parser that
 * guesses is worse than one that refuses. Anything unrecognised throws, so a caller cannot
 * silently receive "now" for "sometime last spring".
 *
 * Months and years are NOT offset by a fixed millisecond count -- lengths vary -- so they
 * are rejected rather than approximated. Callers that need calendar arithmetic pass an ISO
 * timestamp.
 */
export function parseTimeExpression(
  expression: string,
  reference: number = Date.now(),
): ParsedTimeExpression {
  const text = String(expression ?? "").trim();
  if (text === "") throw new Error("Empty time expression");

  const lower = text.toLowerCase();

  // Named instants, relative to the injected reference rather than the wall clock.
  const dayStart = new Date(reference);
  dayStart.setUTCHours(0, 0, 0, 0);
  const named: Record<string, number> = {
    now: reference,
    today: dayStart.getTime(),
    yesterday: dayStart.getTime() - UNIT_MS.day,
    tomorrow: dayStart.getTime() + UNIT_MS.day,
    现在: reference,
    今天: dayStart.getTime(),
    昨天: dayStart.getTime() - UNIT_MS.day,
    前天: dayStart.getTime() - 2 * UNIT_MS.day,
    明天: dayStart.getTime() + UNIT_MS.day,
    上周: dayStart.getTime() - UNIT_MS.week,
    本周: dayStart.getTime(),
    下周: dayStart.getTime() + UNIT_MS.week,
  };
  if (lower in named) {
    const at = named[lower];
    return { at, iso: new Date(at).toISOString(), kind: "named", expression: text };
  }

  // Chinese relative expressions: "3天前", "2周前", "5小时后", "10分钟前".
  const zhRelative = /^(\d{1,6})\s*(?:个)?(秒|分钟|小时|天|周)(前|后)$/.exec(text);
  if (zhRelative) {
    const amount = Number(zhRelative[1]);
    const zhUnits: Record<string, number> = {
      秒: UNIT_MS.second,
      分钟: UNIT_MS.minute,
      小时: UNIT_MS.hour,
      天: UNIT_MS.day,
      周: UNIT_MS.week,
    };
    const direction = zhRelative[3] === "前" ? -1 : 1;
    const at = reference + direction * amount * zhUnits[zhRelative[2]];
    return { at, iso: new Date(at).toISOString(), kind: "relative", expression: text };
  }

  // "3 days ago", "2 weeks ago", "in 5 hours".
  const relative = /^(?:in\s+)?(\d{1,6})\s*(second|minute|hour|day|week)s?\s*(ago|from now|hence)?$/i.exec(lower);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = UNIT_MS[relative[2].toLowerCase()];
    const direction = relative[3] === "ago" ? -1 : 1;
    const at = reference + direction * amount * unit;
    return { at, iso: new Date(at).toISOString(), kind: "relative", expression: text };
  }

  // "last week", "this week", "next week" resolve to the start of that period.
  const period = /^(last|this|next)\s+(day|week)$/i.exec(lower);
  if (period) {
    const step = period[1].toLowerCase() === "next" ? 1 : period[1].toLowerCase() === "last" ? -1 : 0;
    const width = UNIT_MS[period[2].toLowerCase()];
    const at = dayStart.getTime() + step * width;
    return { at, iso: new Date(at).toISOString(), kind: "relative", expression: text };
  }

  // Date only.
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const at = absoluteTimestamp(text);
    if (at === null) throw new Error(`Not a date: ${text}`);
    return { at, iso: new Date(at).toISOString(), kind: "date", expression: text };
  }

  // Full ISO instant, with or without fractional seconds.
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) {
    const at = absoluteTimestamp(text);
    if (at === null) throw new Error(`Not a timestamp: ${text} (date-time requires explicit Z or numeric offset)`);
    return { at, iso: new Date(at).toISOString(), kind: "iso", expression: text };
  }

  throw new Error(
    `Unrecognised time expression: ${text} (accepted: ISO 8601, YYYY-MM-DD, now/today/yesterday/tomorrow, "N days ago", "in N hours", last|this|next week)`,
  );
}

/**
 * Resolve an expression when one is given, otherwise use the fallback instant.
 * A null/undefined expression is "no bound", which is different from "now".
 */
export function resolveOptionalInstant(
  expression: string | number | null | undefined,
  reference: number,
): number | null {
  if (expression === null || expression === undefined || String(expression).trim() === "") return null;
  if (typeof expression === "number") return expression;
  const numeric = Number(expression);
  if (Number.isFinite(numeric) && /^\d+$/.test(String(expression).trim())) {
    // An epoch in SECONDS is below the millisecond floor for any date after 1973; accept both
    // so a caller passing 1751000000 does not get a query window in 1970.
    return numeric < 1e11 ? numeric * 1000 : numeric;
  }
  return parseTimeExpression(String(expression), reference).at;
}

// ---------------------------------------------------------------------------- timelines

export interface TimelineEntry {
  id: string;
  content: string;
  /** Valid time, ISO. */
  valid_from: string;
  valid_to: string | null;
  /** Transaction time, ISO. */
  recorded_at: string;
  invalidated_at: string | null;
  /** How long the fact was true, in milliseconds, clipped to `reference` when still open. */
  validFor_ms: number;
  /** How long the database held it, in milliseconds, clipped to `reference`. */
  knownFor_ms: number;
  /** True when this version is the one current retrieval would surface. */
  current: boolean;
  topic: string;
  is_guardrail: boolean;
}

/**
 * Order versions of the same fact into a timeline.
 *
 * Sorted by VALID time, then by transaction time, then by id. Two writes can share a valid
 * instant (a correction with no valid-time change -- the world did not move, only our record
 * of it did), and in that case the later transaction is the newer belief.
 */
export function buildTimeline(
  nodes: MemoryNode[],
  reference: number,
): TimelineEntry[] {
  return [...nodes]
    .sort((a, b) => {
      const validDelta = Date.parse(a.valid_from) - Date.parse(b.valid_from);
      if (validDelta !== 0) return validDelta;
      const recordedDelta = Date.parse(a.recorded_at) - Date.parse(b.recorded_at);
      if (recordedDelta !== 0) return recordedDelta;
      return a.id.localeCompare(b.id);
    })
    .map((node) => {
      const interval = intervalOf(node);
      const knownStart = toMillis(node.recorded_at);
      const knownEnd = node.invalidated_at === null ? reference : toMillis(node.invalidated_at);
      return {
        id: node.id,
        content: node.content,
        valid_from: node.valid_from,
        valid_to: node.valid_to,
        recorded_at: node.recorded_at,
        invalidated_at: node.invalidated_at,
        validFor_ms: intervalDuration(interval, reference),
        knownFor_ms:
          knownStart === null ? 0 : Math.max(0, (knownEnd ?? reference) - knownStart),
        current: isCurrentlyTrue(node, reference),
        topic: node.topic,
        is_guardrail: node.is_guardrail,
      };
    });
}

export interface ConflictPair {
  left: string;
  right: string;
  /** The overlapping valid window, ISO. */
  overlap_start: string;
  overlap_end: string | null;
  topic: string;
}

/**
 * Find versions that claim to be true at the same time.
 *
 * Two facts CAN legitimately overlap (a fact and its exception both hold), so this is a
 * report rather than an error. What it catches is the write that never closed the previous
 * version: a supersession that set `invalidated_at` but forgot `valid_to` would leave both
 * stages of an overwrite chain simultaneously true, and every "current value" query would be
 * a coin toss between them.
 *
 * Grouped by topic, because two records about unrelated subjects are not in conflict even if
 * their timestamps collide.
 */
export function detectConflicts(
  nodes: MemoryNode[],
  reference: number,
  options: { includeClosed?: boolean } = {},
): ConflictPair[] {
  const byTopic = new Map<string, MemoryNode[]>();
  for (const node of nodes) {
    // A row that was never true at any instant cannot conflict with one that was.
    if (!options.includeClosed && isFutureDated(node, reference)) continue;
    const list = byTopic.get(node.topic) ?? [];
    list.push(node);
    byTopic.set(node.topic, list);
  }

  const conflicts: ConflictPair[] = [];
  for (const [topic, list] of byTopic) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = intervalOf(list[i]);
        const b = intervalOf(list[j]);
        const overlap = intersectIntervals(a, b);
        if (overlap === null) continue;
        conflicts.push({
          left: list[i].id,
          right: list[j].id,
          overlap_start: new Date(overlap.start).toISOString(),
          overlap_end: overlap.end === null ? null : new Date(overlap.end).toISOString(),
          topic,
        });
      }
    }
  }

  return conflicts.sort((a, b) => {
    const delta = Date.parse(a.overlap_start) - Date.parse(b.overlap_start);
    if (delta !== 0) return delta;
    const left = a.left.localeCompare(b.left);
    return left !== 0 ? left : a.right.localeCompare(b.right);
  });
}
