/**
 * Pure startup decisions, extracted from `server.ts` so they can be tested.
 *
 * WHY THIS FILE EXISTS. `src/mcp/server.ts` sat at 52.38% branch coverage, and the reason was structural rather than a lack
 * of tests: the module creates a `MemoryService`, reads the environment, and registers signal handlers at IMPORT time. A test
 * that imported it would open a database and install handlers, so the only safe thing a test could do was not import it -- and
 * the branches inside stayed unmeasured. That left real behaviour untested, in particular:
 *
 *   - the memoisation that RESETS on failure, so that a model or tokenizer which failed to load can be retried. Without the
 *     reset, one transient failure would poison every later call for the process's lifetime, and nothing would say so.
 *   - the environment switches that decide whether a neural model, a tokenizer, or a read-only store is used at all.
 *
 * Extracting them here is not a coverage exercise: these are the decisions that determine whether the server writes to a store
 * the operator believes is read-only, and whether it silently skips the model the operator asked for.
 */

import { fileURLToPath } from "node:url";
import { EMBEDDING_MODEL, embeddingDevice, embeddingDtype, isLocalEmbeddingModel, loadNeuralEmbedder } from "../engine/embedder.js";
export { memoiseCounter, memoiseWithReset } from "../engine/local-tokenizer.js";

/**
 * The embedding seed mode, from the environment.
 *
 * `hybrid` fuses a dense ranking with the lexical one; `blended` is the default. Only the exact value `1` enables hybrid, which
 * matters because an operator setting `CORTEXDB_HYBRID=true` would otherwise get hybrid mode while the docs say `1` -- and a
 * silent difference between what was asked for and what runs is the kind of thing this project keeps fixing.
 */
export function seedModeFromEnv(env: Record<string, string | undefined>): "blended" | "hybrid" {
  return env.CORTEXDB_HYBRID === "1" ? "hybrid" : "blended";
}

/** Whether the store is opened read-only. `"1"` only, for the same reason as above. */
export function readOnlyFromEnv(env: Record<string, string | undefined>): boolean {
  return env.CORTEXDB_READ_ONLY === "1";
}

/**
 * Whether a neural model should be prepared at all.
 *
 * Two separate reasons to say no. A READ-ONLY store must not load a model, because loading it is only useful for warm-up and
 * warm-up writes an embedding cache -- a write to a store the operator opened read-only. And the model is opt-in, because the
 * default build must work with no model present.
 */
export function shouldPrepareModel(env: Record<string, string | undefined>, readOnly: boolean): boolean {
  return !readOnly && env.CORTEXDB_NEURAL === "1";
}

export function loadLocalModel(env: Record<string, string | undefined>) {
  const modelDir = env.CORTEXDB_MODEL_DIR ?? fileURLToPath(new URL("../../models/", import.meta.url));
  const model = env.CORTEXDB_EMBEDDING_MODEL ?? EMBEDDING_MODEL;
  if (!isLocalEmbeddingModel(model)) throw new Error(`Unsupported CORTEXDB_EMBEDDING_MODEL: ${model}`);
  return loadNeuralEmbedder({
    model,
    dtype: embeddingDtype(env.CORTEXDB_EMBEDDING_DTYPE),
    device: embeddingDevice(env.CORTEXDB_EMBEDDING_DEVICE),
    cacheDir: modelDir,
    localModelDir: modelDir,
    allowRemote: false,
  });
}
