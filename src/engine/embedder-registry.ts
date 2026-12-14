/**
 * Pluggable embedding backend registry, extended model catalog, and optional
 * OpenAI-compatible HTTP embedding adapter (module 07).
 *
 * Local-first by default: no remote API is ever called unless the caller
 * explicitly constructs `createOpenAICompatibleEmbedder` or registers a custom
 * backend. Every backend produces L2-normalized Float32Array vectors so cosine
 * similarity stays a plain dot product.
 */

import { createHash } from "node:crypto";
import {
  EMBEDDING_DTYPE,
  EMBEDDING_MODEL,
  MULTILINGUAL_EMBEDDING_MODEL,
  normalizeVector,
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
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Embedding API baseUrl must not contain credentials, a query, or a fragment.");
  }
  return parsed.href.replace(/\/+$/, "");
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
  if (!Number.isInteger(options.dimensions) || options.dimensions <= 0) {
    throw new Error(`Embedding dimensions must be a positive integer, got ${options.dimensions}`);
  }
  const batchSize = options.batchSize ?? 32;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 256) {
    throw new Error("Embedding batchSize must be an integer from 1 to 256.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 2_147_483_647) {
    throw new Error("Embedding timeoutMs must be an integer from 100 to 2147483647.");
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const endpoint = baseUrl.endsWith("/embeddings") ? baseUrl : `${baseUrl}/embeddings`;
  // Same advertised model names on different servers need not share weights.
  // Never include API keys or raw service addresses in persisted cache labels.
  const namespace = createHash("sha256").update(JSON.stringify([endpoint, model, options.dimensions])).digest("hex");

  return {
    model: `openai-compat:${model}:${namespace}`,
    dimensions: options.dimensions,
    isNeural: true,
    async embed(texts: string[]): Promise<EmbeddingVector[]> {
      if (texts.length === 0) return [];
      const out: EmbeddingVector[] = [];

      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let payload: { data?: Array<{ index?: number; embedding?: number[] }> };
        try {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
          const response = await fetchFn(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify({ model, input: batch, dimensions: options.dimensions }),
            signal: controller.signal,
            redirect: "error",
          });
          if (!response.ok) {
            // Error bodies can echo the private query or a credential.
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`Embedding API returned HTTP ${response.status}`);
          }
          payload = await response.json() as typeof payload;
        } finally {
          clearTimeout(timer);
        }

        if (!Array.isArray(payload.data) || payload.data.length !== batch.length) {
          throw new Error(
            `Embedding API returned ${Array.isArray(payload.data) ? payload.data.length : 0} vectors for batch of ${batch.length}.`,
          );
        }

        // All-omitted indices preserve response order for compatible servers.
        // Mixed, repeated or out-of-range indices cannot be aligned safely.
        const hasIndices = payload.data.some(item => item.index !== undefined);
        if (hasIndices && (payload.data.some(item =>
          !Number.isInteger(item.index) || item.index! < 0 || item.index! >= batch.length) ||
          new Set(payload.data.map(item => item.index)).size !== batch.length)) {
          throw new Error("Embedding API returned invalid or duplicate indices.");
        }
        const ordered = hasIndices ? [...payload.data].sort((a, b) => a.index! - b.index!) : payload.data;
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
            if (!Number.isFinite(vector[d])) throw new Error("Embedding value exceeds Float32 range.");
          }
          if (!vector.some(value => value !== 0)) throw new Error("Embedding API returned a zero vector.");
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
  if (vectors.length !== 1 || vectors[0].length !== embedder.dimensions) {
    throw new Error(
      `Embedder warmup dimension mismatch: expected ${embedder.dimensions}, got ${vectors[0]?.length ?? 0}.`,
    );
  }
  return { model: embedder.model, dimensions: embedder.dimensions, tookMs };
}
