/**
 * Diversity-aware deduplication (MMR) and optional Cross-Encoder / HTTP reranking (module 05).
 *
 * Local-first and deterministic by default: MMR operates purely on local vectors or
 * lexical tokens with zero external calls. Cross-encoder / HTTP rerankers are strictly
 * opt-in and degrade cleanly back to the input ranking on failure.
 */

import { cosineSimilarity, type EmbeddingVector } from "./embedder.js";
import { lexicalTokens } from "./text.js";

export interface DiversityCandidate {
  id: string;
  score: number;
  content: string;
  is_guardrail?: boolean;
}

export interface MmrOptions {
  /** Number of results to select (default: all input items). */
  limit?: number;
  /** Relevance vs. diversity trade-off in [0, 1]. 1 = pure relevance, 0 = pure diversity (default 0.7). */
  lambda?: number;
  /** Optional dense embeddings map; falls back to lexical token Jaccard similarity when absent. */
  embeddings?: ReadonlyMap<string, EmbeddingVector>;
  /** Never penalize guardrail items for similarity to ordinary facts (default true). */
  preserveGuardrails?: boolean;
}

function lexicalSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Maximal Marginal Relevance (MMR) reranking to remove near-duplicate memories
 * while keeping the highest-value distinct evidence.
 */
export function applyMmrDiversity<T extends DiversityCandidate>(
  candidates: readonly T[],
  options: MmrOptions = {},
): T[] {
  if (candidates.length <= 1) return [...candidates];
  const limit = Math.min(candidates.length, Math.max(1, options.limit ?? candidates.length));
  const lambda = Math.min(1, Math.max(0, options.lambda ?? 0.7));
  const preserveGuardrails = options.preserveGuardrails ?? true;

  if (lambda === 1) return candidates.slice(0, limit);

  let minScore = Infinity;
  let maxScore = -Infinity;
  for (const item of candidates) {
    if (item.score < minScore) minScore = item.score;
    if (item.score > maxScore) maxScore = item.score;
  }
  const span = maxScore - minScore;
  const normRelevance = (score: number) => (span > 0 ? (score - minScore) / span : 1);

  const embeddings = options.embeddings;
  const tokenSets = new Map<string, Set<string>>();
  const tokensOf = (item: T) => {
    let set = tokenSets.get(item.id);
    if (!set) {
      set = new Set(lexicalTokens(item.content));
      tokenSets.set(item.id, set);
    }
    return set;
  };

  const similarity = (a: T, b: T): number => {
    const va = embeddings?.get(a.id);
    const vb = embeddings?.get(b.id);
    if (va && vb && va.length === vb.length) {
      return Math.max(0, Math.min(1, cosineSimilarity(va, vb)));
    }
    return lexicalSimilarity(tokensOf(a), tokensOf(b));
  };

  const remaining = [...candidates];
  const selected: T[] = [];

  // Always start with the top-ranked item (tie-broken deterministically by id).
  remaining.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  selected.push(remaining.shift()!);

  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i++) {
      const item = remaining[i];
      const rel = normRelevance(item.score);
      let maxSim = 0;
      if (!(preserveGuardrails && item.is_guardrail)) {
        for (const chosen of selected) {
          if (preserveGuardrails && chosen.is_guardrail) continue;
          const sim = similarity(item, chosen);
          if (sim > maxSim) maxSim = sim;
        }
      }
      const mmr = lambda * rel - (1 - lambda) * maxSim;
      if (
        mmr > bestMmr ||
        (mmr === bestMmr && item.id.localeCompare(remaining[bestIdx].id) < 0)
      ) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }

    selected.push(remaining.splice(bestIdx, 1)[0]);
  }

  return selected;
}

// ---------------------------------------------------------------------------- optional reranker

export interface RerankScore {
  index: number;
  score: number;
}

export interface Reranker {
  readonly name: string;
  rerank(query: string, documents: readonly string[], topK?: number): Promise<RerankScore[]>;
}

export interface RerankResult<T> {
  items: T[];
  applied: boolean;
  reranker: string;
  tookMs: number;
  fallbackReason?: string;
}

/**
 * Apply an optional reranker to the top `maxCandidates` items, preserving any
 * tail items and falling back cleanly to the input order on error.
 */
export async function rerankCandidates<T extends DiversityCandidate>(
  query: string,
  candidates: readonly T[],
  reranker: Reranker,
  options: { maxCandidates?: number; topK?: number } = {},
): Promise<RerankResult<T>> {
  const started = performance.now();
  if (candidates.length <= 1) {
    return { items: [...candidates], applied: false, reranker: reranker.name, tookMs: 0 };
  }
  const poolSize = Math.min(candidates.length, Math.max(2, options.maxCandidates ?? 30));
  const pool = candidates.slice(0, poolSize);
  const topK = Math.min(pool.length, Math.max(1, options.topK ?? pool.length));

  try {
    const scores = await reranker.rerank(
      query,
      pool.map((c) => c.content),
      topK,
    );
    const valid = scores
      .filter((s) => Number.isInteger(s.index) && s.index >= 0 && s.index < pool.length && Number.isFinite(s.score))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    if (valid.length === 0) {
      return {
        items: candidates.slice(0, topK),
        applied: false,
        reranker: reranker.name,
        tookMs: performance.now() - started,
        fallbackReason: "reranker returned no valid scores",
      };
    }
    const seen = new Set<number>();
    const reranked: T[] = [];
    for (const entry of valid) {
      if (seen.has(entry.index)) continue;
      seen.add(entry.index);
      reranked.push({ ...pool[entry.index], score: entry.score });
      if (reranked.length >= topK) break;
    }
    return {
      items: reranked,
      applied: true,
      reranker: reranker.name,
      tookMs: performance.now() - started,
    };
  } catch (err) {
    return {
      items: candidates.slice(0, topK),
      applied: false,
      reranker: reranker.name,
      tookMs: performance.now() - started,
      fallbackReason: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface HttpRerankerOptions {
  /** Rerank endpoint such as "http://127.0.0.1:8080/rerank" (TEI/vLLM) or "https://api.jina.ai/v1/rerank". */
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Opt-in HTTP Cross-Encoder reranker compatible with Cohere, Jina, vLLM, and
 * HuggingFace Text Embeddings Inference (`/rerank`).
 */
export function createHttpReranker(options: HttpRerankerOptions): Reranker {
  let parsed: URL;
  try {
    parsed = new URL(options.endpoint);
  } catch {
    throw new Error(`Invalid reranker endpoint URL: ${options.endpoint}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Reranker endpoint must use http: or https:, got ${parsed.protocol}`);
  }
  const model = options.model.trim();
  if (!model) throw new Error("Reranker model name must be non-empty.");
  const timeoutMs = Math.max(100, options.timeoutMs ?? 15_000);
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    name: `http-rerank:${model}`,
    async rerank(query: string, documents: readonly string[], topK?: number): Promise<RerankScore[]> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response;
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
        response = await fetchFn(options.endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            query,
            documents,
            ...(topK ? { top_n: topK } : {}),
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 200);
        throw new Error(`Reranker HTTP ${response.status}: ${detail}`);
      }
      const payload = (await response.json()) as
        | { results?: Array<{ index: number; relevance_score?: number; score?: number }> }
        | Array<{ index: number; score?: number; relevance_score?: number }>;
      const list = Array.isArray(payload) ? payload : payload.results;
      if (!Array.isArray(list)) {
        throw new Error("Unexpected reranker response payload.");
      }
      return list.map((item) => ({
        index: item.index,
        score: item.relevance_score ?? item.score ?? NaN,
      }));
    },
  };
}
