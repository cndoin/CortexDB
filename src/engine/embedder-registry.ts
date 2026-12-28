/**
 * Pluggable embedding backend registry, extended model catalog, and optional
 * OpenAI-compatible HTTP embedding adapter (module 07).
 *
 * Local-first by default: no remote API is ever called unless the caller
 * explicitly constructs `createOpenAICompatibleEmbedder` or registers a custom
 * backend. Every backend produces L2-normalized Float32Array vectors so cosine
 * similarity stays a plain dot product.
 */

import {
  EMBEDDING_DTYPE,
  EMBEDDING_MODEL,
  MULTILINGUAL_EMBEDDING_MODEL,
  normalizeVector,
  isFiniteEmbeddingVector,
  type Embedder,
  type EmbeddingDtype,
  type EmbeddingVector,
} from "./embedder.js";

export interface EmbeddingModelSpec {
  readonly id: string;
  readonly dimensions: number;
  readonly defaultDtype: EmbeddingDtype;
  readonly pooling: "mean" | "cls" | "last_token";
  readonly license: string;
  readonly languages: "en" | "multilingual";
  readonly codeOptimized: boolean;
  readonly experimental: boolean;
  readonly notes: string;
}

/**
 * Candidate local ONNX embedding models tracked by CortexDB 2.0.
 *
 * Only `Xenova/all-MiniLM-L6-v2` and `Xenova/paraphrase-multilingual-MiniLM-L12-v2`
 * are verified in the default local matrix; the remaining entries are catalogued
 * with their dimensions, pooling mode, and license for pluggable experimentation.
 */
export const EMBEDDING_MODEL_CATALOG: readonly EmbeddingModelSpec[] = [
  {
    id: EMBEDDING_MODEL,
    dimensions: 384,
    defaultDtype: EMBEDDING_DTYPE,
    pooling: "mean",
    license: "Apache-2.0",
    languages: "en",
    codeOptimized: false,
    experimental: false,
    notes: "Default lightweight English compatibility model (~22 MB q8).",
  },
  {
    id: MULTILINGUAL_EMBEDDING_MODEL,
    dimensions: 384,
    defaultDtype: EMBEDDING_DTYPE,
    pooling: "mean",
    license: "Apache-2.0",
    languages: "multilingual",
    codeOptimized: false,
    experimental: false,
    notes: "Verified local multilingual ONNX model (q8/q4, CPU and DirectML).",
  },
  {
    id: "ibm-granite/granite-embedding-107m-multilingual",
    dimensions: 384,
    defaultDtype: "q8",
    pooling: "cls",
    license: "Apache-2.0",
    languages: "multilingual",
    codeOptimized: false,
    experimental: true,
    notes: "Lightweight 384-d multilingual candidate (Apache-2.0).",
  },
  {
    id: "ibm-granite/granite-embedding-278m-multilingual",
    dimensions: 768,
    defaultDtype: "q8",
    pooling: "cls",
    license: "Apache-2.0",
    languages: "multilingual",
    codeOptimized: false,
    experimental: true,
    notes: "Higher-accuracy 768-d multilingual candidate (Apache-2.0).",
  },
  {
    id: "onnx-community/Qwen3-Embedding-0.6B-ONNX",
    dimensions: 1024,
    defaultDtype: "q8",
    pooling: "last_token",
    license: "Apache-2.0",
    languages: "multilingual",
    codeOptimized: true,
    experimental: true,
    notes: "Multilingual and code retrieval candidate (1024-d, Apache-2.0).",
  },
  {
    id: "Xenova/bge-m3",
    dimensions: 1024,
    defaultDtype: "q8",
    pooling: "cls",
    license: "MIT",
    languages: "multilingual",
    codeOptimized: false,
    experimental: true,
    notes: "Multilingual dense/hybrid retrieval candidate (1024-d, MIT).",
  },
] as const;

export function lookupEmbeddingModel(id: string): EmbeddingModelSpec | undefined {
  return EMBEDDING_MODEL_CATALOG.find((spec) => spec.id === id);
}

// ---------------------------------------------------------------------------- plugin registry

export type EmbedderFactory = (options?: Record<string, unknown>) => Embedder | Promise<Embedder>;

const backends = new Map<string, EmbedderFactory>();

export function registerEmbedderBackend(name: string, factory: EmbedderFactory): void {
  const key = name.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) {
    throw new Error(`Invalid embedder backend name: ${name}`);
  }
  backends.set(key, factory);
}

export function unregisterEmbedderBackend(name: string): boolean {
  return backends.delete(name.trim().toLowerCase());
}

export function listEmbedderBackends(): string[] {
  return [...backends.keys()].sort();
}

export async function createRegisteredEmbedder(
  name: string,
  options?: Record<string, unknown>,
): Promise<Embedder> {
  const key = name.trim().toLowerCase();
  const factory = backends.get(key);
  if (!factory) {
    const available = listEmbedderBackends();
    throw new Error(
      `Unknown embedder backend "${name}". Registered backends: ${available.length ? available.join(", ") : "(none)"}`,
    );
  }
  return await factory(options);
}

// ---------------------------------------------------------------------------- OpenAI-compatible HTTP adapter

export interface OpenAICompatibleEmbedderOptions {
  /** Base URL such as "http://127.0.0.1:11434/v1" (Ollama) or "https://api.openai.com/v1". */
  baseUrl: string;
  /** Model identifier sent in the request body. */
  model: string;
  /** Expected output vector dimensionality. */
  dimensions: number;
  /** Optional bearer token (not required for local Ollama / vLLM). */
  apiKey?: string;
  /** Batch size per HTTP call (default 32, max 256). */
  batchSize?: number;
  /** Request timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
  /** Custom fetch implementation for testing or custom transports. */
  fetchImpl?: typeof fetch;
}

function validateHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid embedding API baseUrl: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Embedding API baseUrl must use http: or https:, got ${parsed.protocol}`);
  }
  return raw.replace(/\/+$/, "");
}

/**
 * Opt-in OpenAI-compatible `/embeddings` client.
 *
 * Works with local servers (Ollama, vLLM, LM Studio, TEI) as well as cloud APIs.
 * Validates response ordering by `index`, verifies dimensionality and finite values,
 * and L2-normalizes every returned vector.
 */
export function createOpenAICompatibleEmbedder(options: OpenAICompatibleEmbedderOptions): Embedder {
  const baseUrl = validateHttpUrl(options.baseUrl);
  const model = options.model.trim();
  if (!model) throw new Error("Embedding model name must be non-empty.");
  if (!Number.isSafeInteger(options.dimensions) || options.dimensions <= 0) {
    throw new Error(`Embedding dimensions must be a positive integer, got ${options.dimensions}`);
  }
  const batchSize = Math.min(256, Math.max(1, options.batchSize ?? 32));
  const timeoutMs = Math.max(100, options.timeoutMs ?? 30_000);
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = baseUrl.endsWith("/embeddings") ? baseUrl : `${baseUrl}/embeddings`;

  return {
    model: `openai-compat:${model}`,
    dimensions: options.dimensions,
    isNeural: true,
    async embed(texts: string[]): Promise<EmbeddingVector[]> {
      if (texts.length === 0) return [];
      const out: EmbeddingVector[] = [];

      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response: Response;
        try {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
          response = await fetchFn(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify({ model, input: batch, dimensions: options.dimensions }),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (!response.ok) {
          const detail = (await response.text().catch(() => "")).slice(0, 200);
          throw new Error(`Embedding API returned HTTP ${response.status}: ${detail}`);
        }

        const payload = (await response.json()) as {
          data?: Array<{ index?: number; embedding?: number[] }>;
        };
        if (!Array.isArray(payload.data) || payload.data.length !== batch.length) {
          throw new Error(
            `Embedding API returned ${Array.isArray(payload.data) ? payload.data.length : 0} vectors for batch of ${batch.length}.`,
          );
        }

        // Some compatible endpoints omit every index and guarantee input
        // order. Otherwise require a complete, unique permutation; sorting
        // alone silently associates duplicate or missing indexes with the wrong text.
        const hasAnyIndex = payload.data.some(row => row?.index !== undefined);
        let ordered = payload.data;
        if (hasAnyIndex) {
          const indexes = new Set<number>();
          for (const row of payload.data) {
            const index = row?.index;
            if (typeof index !== "number" || !Number.isInteger(index) ||
                index < 0 || index >= batch.length || indexes.has(index)) {
              throw new Error("Embedding API returned invalid or duplicate response indexes.");
            }
            indexes.add(index);
          }
          ordered = [...payload.data].sort((a, b) => a.index! - b.index!);
        }
        for (let i = 0; i < ordered.length; i++) {
          const raw = ordered[i]?.embedding;
          if (!Array.isArray(raw) || raw.length !== options.dimensions) {
            throw new Error(
              `Embedding vector ${i} has length ${Array.isArray(raw) ? raw.length : 0}, expected ${options.dimensions}.`,
            );
          }
          const vector = new Float32Array(options.dimensions);
          for (let d = 0; d < options.dimensions; d++) {
            const val = raw[d];
            if (typeof val !== "number" || !Number.isFinite(val)) {
              throw new Error(`Embedding vector ${i} contains non-finite value at dimension ${d}.`);
            }
            vector[d] = val;
          }
          if (!isFiniteEmbeddingVector(vector, options.dimensions)) {
            throw new Error(`Embedding vector ${i} contains a value outside the finite Float32 range.`);
          }
          out.push(normalizeVector(vector));
        }
      }

      return out;
    },
  };
}

/** Pre-warm an embedder once and verify its output dimensionality. */
export async function warmupEmbedder(embedder: Embedder): Promise<{
  model: string;
  dimensions: number;
  tookMs: number;
}> {
  const started = performance.now();
  const vectors = await embedder.embed(["cortexdb warmup probe"]);
  const tookMs = performance.now() - started;
  if (vectors.length !== 1 || !isFiniteEmbeddingVector(vectors[0], embedder.dimensions)) {
    throw new Error(
      `Embedder warmup invalid dimensions or non-finite vector: expected ${embedder.dimensions}, got ${vectors[0]?.length ?? 0}.`,
    );
  }
  return { model: embedder.model, dimensions: embedder.dimensions, tookMs };
}
