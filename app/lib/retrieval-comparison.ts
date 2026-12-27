import type { RetrievalMode } from "@/src/engine/router";

export const COMPARISON_MODES =
  ["blended", "routed", "lexical", "graph", "semantic", "hybrid"] as const satisfies readonly RetrievalMode[];
export type ComparisonMode = (typeof COMPARISON_MODES)[number];

export interface ComparisonRun {
  retrieval_mode: ComparisonMode;
  took_ms: number;
  answerability: { verdict: string };
  ranked: { id: string; content: string; via: string | null }[];
  route?: {
    execution?: { path: string; status: string; candidates: number }[];
  };
}

export interface ComparisonResult {
  query: string;
  asOf: string;
  shared: number;
  runs: [ComparisonRun, ComparisonRun];
}


function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function validRun(value: unknown, mode: ComparisonMode): value is ComparisonRun {
  if (!record(value) || value.retrieval_mode !== mode ||
      typeof value.took_ms !== "number" || !Number.isFinite(value.took_ms) || value.took_ms < 0 ||
      !record(value.answerability) || typeof value.answerability.verdict !== "string" ||
      !["ANSWERABLE", "WEAK", "INSUFFICIENT"].includes(value.answerability.verdict) ||
      !Array.isArray(value.ranked) || value.ranked.length > 10 ||
      !value.ranked.every(item => record(item) && typeof item.id === "string" && !!item.id &&
        typeof item.content === "string" && (item.via === null || typeof item.via === "string"))) return false;
  if (new Set(value.ranked.map(item => item.id)).size !== value.ranked.length) return false;
  if (value.route === undefined) return true;
  return record(value.route) && (value.route.execution === undefined ||
    (Array.isArray(value.route.execution) && value.route.execution.every(path => record(path) &&
      typeof path.path === "string" && !!path.path && typeof path.status === "string" && !!path.status &&
      nonnegativeInteger(path.candidates))));
}

/** Validate the scope and visible metrics of the two actual retrieval runs.
 * An arbitrary successful HTTP payload is not evidence of a valid comparison.
 */
export function validRetrievalComparison(value: unknown, query: string, left: ComparisonMode, right: ComparisonMode): value is ComparisonResult {
  if (!record(value) || value.query !== query.trim() || left === right ||
      typeof value.asOf !== "string" || !Number.isFinite(Date.parse(value.asOf)) ||
      !nonnegativeInteger(value.shared) || !Array.isArray(value.runs) || value.runs.length !== 2 ||
      !validRun(value.runs[0], left) || !validRun(value.runs[1], right)) return false;
  const ids = new Set(value.runs[0].ranked.map(item => item.id));
  return value.shared === value.runs[1].ranked.filter(item => ids.has(item.id)).length;
}
