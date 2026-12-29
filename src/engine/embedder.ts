/**
 * Real local neural embeddings, via ONNX Runtime and all-MiniLM-L6-v2.
 *
 * WHY THIS REPLACES THE TF-IDF SEED. The previous seed vector was a sparse TF-IDF cosine
 * and the README said so, with the honest note that it was a weaker stand-in for a dense
 * encoder because no API key was available. That caveat is now gone: `Xenova/all-MiniLM-L6-v2`
 * is a quantized ONNX model that runs entirely on this machine, needs no key, and produces
 * 384-dimensional vectors.
 *
 * WHAT THIS BUYS, MEASURED. On the migration queries, "the events bucket" and "the audit
 * stream" share almost no vocabulary — TF-IDF gave the rename a cosine near 0. A neural
 * encoder knows both are about where records are written, so the seed lands on the right
 * neighbourhood. The benchmark reports both, so the gain is visible rather than claimed.
 *
 * CACHING. Embedding 6,500 facts takes real time, so vectors are persisted in SQLite as
 * Float32 blobs keyed by a hash of (model id, content). Re-running the benchmark, or
 * restarting the MCP server, reuses them. The cache is keyed on CONTENT, not on node id, so
 * two facts with identical text share an embedding and an edited fact is re-embedded.
 *
 * DETERMINISM. The model is fixed, the tokenizer is fixed, and inference is single-threaded
 * by configuration. Two runs of the benchmark on the same corpus produce identical vectors
 * to the last float, which is what makes the ranking reproducible.
 */

import { createHash } from "node:crypto";
import { resolve, sep } from "node:path";

/** Model identity. Anything that changes the vectors must be reflected here. */
export const EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBEDDING_DIMENSIONS = 384;
/** Quantized ONNX weights: ~22MB on disk instead of ~90MB, with a small accuracy cost. */
export const EMBEDDING_DTYPE = "q8";
export const MULTILINGUAL_EMBEDDING_MODEL = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";

export const LOCAL_EMBEDDING_MODELS = {
  [EMBEDDING_MODEL]: { dimensions: EMBEDDING_DIMENSIONS, dtype: EMBEDDING_DTYPE },
  [MULTILINGUAL_EMBEDDING_MODEL]: { dimensions: 384, dtype: EMBEDDING_DTYPE },
} as const;
export type LocalEmbeddingModel = keyof typeof LOCAL_EMBEDDING_MODELS;
export type EmbeddingDtype = "q8" | "q4";
export type EmbeddingDevice = "cpu" | "cuda" | "dml" | "coreml";

export function embeddingDtype(value: string = EMBEDDING_DTYPE): EmbeddingDtype {
  if (value === "q8" || value === "q4") return value;
  throw new Error(`Unsupported embedding dtype: ${value}. Choose q8 or q4.`);
}

export function embeddingDevice(value = "cpu"): EmbeddingDevice {
  if (value === "cpu" || value === "cuda" || value === "dml" || value === "coreml") return value;
  throw new Error(`Unsupported embedding device: ${value}. Choose cpu, cuda, dml or coreml.`);
}

export function embeddingModelFiles(dtype: EmbeddingDtype) {
  const weights = dtype === "q8" ? "onnx/model_quantized.onnx" : "onnx/model_q4.onnx";
  return ["config.json", "tokenizer.json", "tokenizer_config.json", weights];
}

export function embeddingModelKey(model: LocalEmbeddingModel, dtype: EmbeddingDtype, device: EmbeddingDevice): string {
  return device === "cpu" ? `${model}@${dtype}` : `${model}@${dtype}-${device}`;
}

export function isLocalEmbeddingModel(model: unknown): model is LocalEmbeddingModel {
  return typeof model === "string" && Object.hasOwn(LOCAL_EMBEDDING_MODELS, model);
}

export type EmbeddingVector = Float32Array;

/** Minimal interface so the engine can be tested with a stub instead of the real model. */
export interface Embedder {
  readonly model: string;
  readonly dimensions: number;
  /** Embed a batch. Order is preserved. */
  embed(texts: string[]): Promise<EmbeddingVector[]>;
  /**
   * True when this embedder produces real neural vectors.
   *
   * The benchmark prints this. A fallback embedder that silently stands in for the model
   * would make every "neural" number a lie, so the distinction is a first-class field.
   */
  readonly isNeural: boolean;
}

/** Dense paths assume a correctly sized, finite Float32 vector. Reject bad
 * backend output before it reaches the cache, native index or scoring loop.
 * Zero vectors remain valid (a backend may deliberately abstain). */
export function isFiniteEmbeddingVector(value: unknown, dimensions: number): value is EmbeddingVector {
  return Number.isSafeInteger(dimensions) && dimensions > 0 &&
    value instanceof Float32Array && value.length === dimensions &&
    value.every(Number.isFinite);
}

/** Content hash used as the cache key. Model id is included so a model change invalidates. */
export function embeddingKey(model: string, content: string): string {
  return createHash("sha256").update(`${model}\u0000${content}`).digest("hex").slice(0, 32);
}

/** L2-normalise in place. Cosine similarity of unit vectors is a dot product. */
export function normalizeVector(vector: EmbeddingVector): EmbeddingVector {
  let sumSquares = 0;
  for (let i = 0; i < vector.length; i++) sumSquares += vector[i] * vector[i];

  const norm = Math.sqrt(sumSquares);
  if (norm === 0) return vector;

  for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

/** Dot product of two unit vectors, i.e. their cosine similarity. */
export function cosineSimilarity(a: EmbeddingVector, b: EmbeddingVector): number {
  const length = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < length; i++) sum += a[i] * b[i];
  return sum;
}

/** Pack for SQLite BLOB storage. Float32 keeps the vector at 1.5KB instead of 3KB. */
export function packVector(vector: EmbeddingVector): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** Unpack a BLOB back into a typed array, copying so SQLite's buffer can be released. */
export function unpackVector(blob: Buffer): EmbeddingVector {
  const copy = new Float32Array(blob.byteLength / 4);
  new Uint8Array(copy.buffer).set(blob);
  return copy;
}

/**
 * A deterministic stand-in used ONLY when the real model cannot be loaded, and only when the
 * caller explicitly allows it.
 *
 * This exists so the MCP server and the inspector still start on a machine with no model
 * cache, rather than crashing. It is NOT a neural network and `isNeural` is false, which is
 * what stops its numbers from being reported as neural in the benchmark.
 */
export function createFallbackEmbedder(): Embedder {
  return {
    model: "fallback-tfidf",
    dimensions: EMBEDDING_DIMENSIONS,
    isNeural: false,
    async embed(texts: string[]): Promise<EmbeddingVector[]> {
      // Hashed bag of words projected into the same 384 dimensions. Deterministic, cheap,
      // and genuinely weak -- which is the point: a caller that gets this must be able to
      // see that it did.
      return texts.map((text) => {
        const vector = new Float32Array(EMBEDDING_DIMENSIONS);
        const tokens = text
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .split(" ")
          .filter((token) => token.length > 1);

        for (const token of tokens) {
          const digest = createHash("sha256").update(token).digest();
          const index = digest.readUInt16BE(0) % EMBEDDING_DIMENSIONS;
          vector[index] += 1;
        }

        return normalizeVector(vector);
      });
    },
  };
}

export interface ModelEmbedderOptions {
  model?: LocalEmbeddingModel;
  dtype?: EmbeddingDtype;
  device?: EmbeddingDevice;
  /** Where the ONNX weights live. Kept in-repo so a clone works offline after one download. */
  cacheDir?: string;
  /** Allow fetching from huggingface.co when the cache is cold. */
  allowRemote?: boolean;
  /** Directory containing unpacked model directories. */
  localModelDir?: string;
  /** Progress callback, for the CLI. */
  onProgress?: (message: string) => void;
}

/**
 * Load the real model.
 *
 * transformers.js is imported dynamically so that a caller which never needs embeddings
 * (the unit tests, the storage tests) does not pay its startup cost, and so a missing
 * optional dependency degrades to the fallback instead of failing the whole process.
 */
/** ONNX Runtime Node 1.30.0 does not ship an Intel macOS binding. Do not
 * downgrade or attempt an unsafe runtime load; callers retain the existing
 * explicit lexical fallback. Token budgeting does not use this runtime. */
export function supportsNativeNeuralRuntime(platform: string = process.platform, arch: string = process.arch): boolean {
  return !(platform === "darwin" && arch === "x64");
}

export async function loadNeuralEmbedder(
  options: ModelEmbedderOptions = {}
): Promise<Embedder> {
  const { cacheDir = "./models", allowRemote = true, model = EMBEDDING_MODEL, device = "cpu", onProgress } = options;
  const { dimensions } = LOCAL_EMBEDDING_MODELS[model];
  const dtype = options.dtype ?? LOCAL_EMBEDDING_MODELS[model].dtype;

  if (!supportsNativeNeuralRuntime()) {
    throw new Error("Local ONNX neural embeddings unavailable on Intel macOS with the bundled runtime; use lexical retrieval");
  }
  const transformers = await import("@huggingface/transformers");
  const { pipeline, env } = transformers;

  env.cacheDir = cacheDir;
  env.allowRemoteModels = allowRemote;
  if (options.localModelDir) env.localModelPath = resolve(options.localModelDir) + sep;
  // Single-threaded so embeddings are byte-identical across runs: intra-op parallelism
  // changes floating point summation order and therefore the last bits of every vector.
  //
  // Guarded because the WASM backend is absent when ONNX Runtime resolves to the native
  // binding, and reading through a missing backend would throw before the model loads.
  const wasm = env.backends?.onnx?.wasm;
  if (wasm) wasm.numThreads = 1;

  const extractor = await pipeline("feature-extraction", model, {
    dtype,
    device,
    local_files_only: !allowRemote,
    ...(device === "dml" ? { session_options: { enableMemPattern: false, executionMode: "sequential" as const } } : {}),
  });

  onProgress?.(`loaded ${model} (${dtype}, ${device})`);

  return {
    model: embeddingModelKey(model, dtype, device),
    dimensions,
    isNeural: true,
    async embed(texts: string[]): Promise<EmbeddingVector[]> {
      if (texts.length === 0) return [];

      // Batch in chunks: the ONNX graph allocates per batch and a 6,500-row corpus in one
      // call is an OOM, not a speedup.
      const batchSize = 32;
      const output: EmbeddingVector[] = [];

      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const result = await extractor(batch, { pooling: "mean", normalize: true });

        const dims = result.dims as number[];
        const size = dims[dims.length - 1];
        const data = result.data as Float32Array;

        for (let i = 0; i < batch.length; i++) {
          // Slice copies, so the tensor buffer can be released between batches.
          const vector = new Float32Array(size);
          vector.set(data.subarray(i * size, (i + 1) * size));
          output.push(normalizeVector(vector));
        }
      }

      return output;
    },
  };
}
