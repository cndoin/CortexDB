/**
 * Historical graph retrieval must not run against today's invalidation state.
 * A version with a closed validity interval is eligible inside that interval,
 * even if we now consider it superseded. Conversely, transaction-only
 * supersession (invalidated_at set with no valid_to) has no historical closing
 * interval to support resurrection. Never invent one.
 *
 * Build an isolated, effective-time graph for explicit historical queries. The
 * solver sees only eligible nodes/edges, and temporary open intervals disable
 * redirects to successors outside that historical snapshot. Return originals
 * (including valid_to and invalidated_at) for provenance, never projected rows.
 * This is a validity-time view under current knowledge, not a historical
 * transaction-clock reconstruction; callers needing the latter use asOf().
 */
import { indexCorpus, retrieve, type IndexedCorpus, type RetrieverOptions } from "./tc-synppr.js";
import { isAnswerableAt, isTrueAt } from "./temporal.js";
import type { MemoryNode, RetrievalTrace } from "./types.js";

export function isHistoricallyEligible(node: MemoryNode, at: number): boolean {
  return isAnswerableAt(node, { validTime: at }) &&
    (node.valid_to !== null || isTrueAt(node, at));
}

export function retrieveAtValidityTime(corpus: IndexedCorpus, query: string, options: RetrieverOptions & {
  config: NonNullable<RetrieverOptions["config"]>;
}): RetrievalTrace {
  const at = options.config.now;
  const selected = [...corpus.nodes.values()].filter(node => isHistoricallyEligible(node, at));
  const ids = new Set(selected.map(node => node.id));
  const projected = selected.map(node => ({...node, valid_to:null, invalidated_at:null}));
  // Rebuild statistics on the actual eligible view; future/retired vocabulary
  // cannot suppress seeds or participate in the historical walk.
  const view = indexCorpus(projected,
    corpus.edges.filter(edge => ids.has(edge.from_id) && ids.has(edge.to_id)),
    corpus.embeddings ? new Map(corpus.embeddings) : undefined,
    corpus.embeddingModel ?? undefined, undefined, undefined, corpus.lowMemory);
  const trace=retrieve(view, query, options);
  return { ...trace, ranked: trace.ranked.map(hit => ({ ...hit, node: corpus.nodes.get(hit.node.id)! })) };
}
