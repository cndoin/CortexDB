import { search } from "../mcp/handlers.js";
import type { MemoryService } from "../storage/service.js";
import { BM25Retriever } from "./retrievers.js";

interface EvidenceQuery {
  id: string;
  type: string;
  text: string;
  expected: ReadonlySet<string>;
  answerable: boolean;
}

export async function evaluateEvidence(
  service: MemoryService,
  query: EvidenceQuery,
  options: { topK: number; now: number; prepareMs: number; evidenceId: (node: string) => string | undefined },
) {
  const bm25 = new BM25Retriever(service.store);
  const modes = service.activeEmbeddingModel ? ["bm25", "blended", "routed", "semantic"] : ["bm25", "blended", "routed"];
  const outcomes = [];
  for (const mode of modes) {
    const started = performance.now();
    const result = mode === "bm25" ? undefined : await search(
      { query: query.text, mode, top_k: options.topK }, { service, now: options.now },
    );
    const ranked = result?.ranked ?? bm25.search(query.text, options.topK);
    const latencyMs = performance.now() - started;
    const rankedIds = [...new Set(ranked.flatMap(({ id }) => options.evidenceId(id) ?? []))];
    const matched = rankedIds.filter((id) => query.expected.has(id)).length;
    const first = rankedIds.findIndex((id) => query.expected.has(id));
    outcomes.push({
      mode,
      latency_ms: latencyMs,
      prepare_ms: options.prepareMs,
      ranked_ids: rankedIds,
      question_id: query.id,
      question_type: query.type,
      evidence_ids: [...query.expected],
      verdict: result?.answerability.verdict ?? null,
      recall_at_k: query.expected.size ? matched / query.expected.size : null,
      reciprocal_rank: query.expected.size ? (first === -1 ? 0 : 1 / (first + 1)) : null,
      answerable: query.answerable,
    });
  }
  return outcomes;
}

export type EvidenceTrial = Awaited<ReturnType<typeof evaluateEvidence>>[number];

function summarize(rows: EvidenceTrial[]) {
  const labelled = rows.filter((row) => row.recall_at_k !== null);
  const positives = rows.filter((row) => row.answerable);
  const negatives = rows.filter((row) => !row.answerable && row.verdict !== null);
  const latencies = rows.map((row) => row.latency_ms).sort((a, b) => a - b);
  return {
    queries: rows.length,
    labelled_queries: labelled.length,
    recall_at_k: labelled.length ? labelled.reduce((total, row) => total + row.recall_at_k!, 0) / labelled.length : null,
    mrr_at_k: labelled.length ? labelled.reduce((total, row) => total + row.reciprocal_rank!, 0) / labelled.length : null,
    p95_ms: latencies[Math.ceil(latencies.length * 0.95) - 1] ?? null,
    answerable_queries: positives.length,
    answerable_empty: positives.filter((row) => row.ranked_ids.length === 0).length,
    answerable_insufficient: positives.filter((row) => row.verdict === "INSUFFICIENT").length,
    abstention_queries: negatives.length,
    insufficient: negatives.filter((row) => row.verdict === "INSUFFICIENT").length,
    weak_on_abstention: negatives.filter((row) => row.verdict === "WEAK").length,
  };
}

export function summarizeEvidence(results: EvidenceTrial[]) {
  const modes = [...new Set(results.map((row) => row.mode))];
  return Object.fromEntries(modes.map((mode) => {
    const rows = results.filter((row) => row.mode === mode);
    const types = [...new Set(rows.map((row) => row.question_type))];
    return [mode, {
      ...summarize(rows),
      by_question_type: Object.fromEntries(types.map((type) => [type, summarize(rows.filter((row) => row.question_type === type))])),
    }];
  }));
}
