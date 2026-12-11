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
  asOf: string;
  shared: number;
  runs: [ComparisonRun, ComparisonRun];
}
