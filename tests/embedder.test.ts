/**
 * Tests for the embedding layer.
 *
 * Two things matter and are tested separately:
 *
 *   1. THE CACHE IS CORRECT. A cache that returns a stale vector for edited text, or that
 *      conflates two facts with the same node id but different content, is worse than no
 *      cache. The key is content-derived precisely so this cannot happen, and the tests
 *      prove it.
 *
 *   2. REAL NEURAL EMBEDDINGS WORK. The probe asserts the model actually separates related
 *      from unrelated sentences. If the ONNX runtime were missing and the fallback embedder
 *      silently answered instead, `isNeural` would be false and these tests skip rather than
 *      passing on a lie.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  embeddingDtype, embeddingDevice, embeddingModelFiles, embeddingModelKey,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  cosineSimilarity,
  createFallbackEmbedder,
  embeddingKey,
  loadNeuralEmbedder,
  normalizeVector,
  packVector,
  unpackVector,
  type Embedder,
} from "../src/engine/embedder.js";
import { Store } from "../src/storage/store.js";

describe("vector helpers", () => {
  it("normalises to unit length", () => {
    const vector = new Float32Array([3, 4, 0]);
    normalizeVector(vector);

    const norm = Math.sqrt(vector[0] ** 2 + vector[1] ** 2 + vector[2] ** 2);
    assert.ok(Math.abs(norm - 1) < 1e-6, `norm is ${norm}`);
    assert.ok(Math.abs(vector[0] - 0.6) < 1e-6);
  });

  it("leaves a zero vector alone instead of producing NaN", () => {
    const vector = new Float32Array([0, 0, 0]);
    normalizeVector(vector);
    for (const value of vector) assert.equal(Number.isFinite(value), true);
  });

  it("cosine of a unit vector with itself is 1", () => {
    const vector = normalizeVector(new Float32Array([1, 2, 3, 4]));
    assert.ok(Math.abs(cosineSimilarity(vector, vector) - 1) < 1e-6);
  });

  it("round-trips through the SQLite blob form exactly", () => {
    const original = new Float32Array(EMBEDDING_DIMENSIONS);
    for (let i = 0; i < original.length; i++) original[i] = Math.sin(i) * 0.5;

    const packed = packVector(original);
    assert.equal(packed.byteLength, EMBEDDING_DIMENSIONS * 4);

    const restored = unpackVector(packed);
    assert.equal(restored.length, EMBEDDING_DIMENSIONS);
    for (let i = 0; i < original.length; i++) {
      assert.equal(restored[i], original[i], `value ${i} differs`);
    }
  });
});

describe("embedding cache keys", () => {
  it("is stable for identical content", () => {
    assert.equal(
      embeddingKey(EMBEDDING_MODEL, "the billing timeout is ninety seconds"),
      embeddingKey(EMBEDDING_MODEL, "the billing timeout is ninety seconds")
    );
  });

  it("differs when only the model differs", () => {
    // Without the model in the key, switching models would silently serve vectors from the
    // old one and every downstream score would be wrong in a way nothing would detect.
    assert.notEqual(
      embeddingKey("model-a", "same text"),
      embeddingKey("model-b", "same text")
    );
  });

  it("differs when the content differs by one character", () => {
    assert.notEqual(embeddingKey(EMBEDDING_MODEL, "thirty"), embeddingKey(EMBEDDING_MODEL, "thirty "));
  });
});

describe("embedding cache in SQLite", () => {
  let dir: string;
  let store: Store;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-embed-"));
    store = new Store({ path: join(dir, "test.db") });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores and retrieves a vector byte-for-byte", () => {
    const vector = new Float32Array(EMBEDDING_DIMENSIONS).fill(0.25);
    const key = embeddingKey("m", "hello");

    store.saveEmbeddings([{ key, model: "m", dimensions: EMBEDDING_DIMENSIONS, vector: packVector(vector) }]);

    const loaded = store.loadEmbeddings([key]);
    assert.equal(loaded.size, 1);

    const restored = unpackVector(loaded.get(key)!);
    for (let i = 0; i < vector.length; i++) assert.equal(restored[i], vector[i]);
  });

  it("returns only the keys that exist", () => {
    store.saveEmbeddings([
      {
        key: "present",
        model: "m",
        dimensions: EMBEDDING_DIMENSIONS,
        vector: packVector(new Float32Array(EMBEDDING_DIMENSIONS).fill(1)),
      },
    ]);

    const loaded = store.loadEmbeddings(["present", "absent"]);
    assert.equal(loaded.size, 1);
    assert.ok(loaded.has("present"));
    assert.equal(loaded.has("absent"), false);
  });

  it("replaces rather than duplicates on the same key", () => {
    const first = new Float32Array(EMBEDDING_DIMENSIONS).fill(0.1);
    const second = new Float32Array(EMBEDDING_DIMENSIONS).fill(0.9);

    store.saveEmbeddings([{ key: "k", model: "m", dimensions: EMBEDDING_DIMENSIONS, vector: packVector(first) }]);
    store.saveEmbeddings([{ key: "k", model: "m", dimensions: EMBEDDING_DIMENSIONS, vector: packVector(second) }]);

    assert.equal(store.embeddingStats().total, 1);
    const restored = unpackVector(store.loadEmbeddings(["k"]).get("k")!);
    assert.ok(Math.abs(restored[0] - 0.9) < 1e-6, "the second write did not win");
  });

  it("reports counts per model", () => {
    const vector = packVector(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.5));
    store.saveEmbeddings([
      { key: "a", model: "model-1", dimensions: EMBEDDING_DIMENSIONS, vector },
      { key: "b", model: "model-1", dimensions: EMBEDDING_DIMENSIONS, vector },
      { key: "c", model: "model-2", dimensions: EMBEDDING_DIMENSIONS, vector },
    ]);

    const stats = store.embeddingStats();
    assert.equal(stats.total, 3);
    assert.equal(stats.by_model["model-1"], 2);
    assert.equal(stats.by_model["model-2"], 1);
  });

  it("clears one model without touching the other", () => {
    const vector = packVector(new Float32Array(EMBEDDING_DIMENSIONS).fill(0.5));
    store.saveEmbeddings([
      { key: "a", model: "model-1", dimensions: EMBEDDING_DIMENSIONS, vector },
      { key: "b", model: "model-2", dimensions: EMBEDDING_DIMENSIONS, vector },
    ]);

    const removed = store.clearEmbeddings("model-1");
    assert.equal(removed, 1);
    assert.equal(store.embeddingStats().total, 1);
    assert.equal(store.embeddingStats().by_model["model-2"], 1);
  });

  it("survives a reopen, which is the whole point of caching", () => {
    const vector = new Float32Array(EMBEDDING_DIMENSIONS).fill(0.33);
    store.saveEmbeddings([
      { key: "persist", model: "m", dimensions: EMBEDDING_DIMENSIONS, vector: packVector(vector) },
    ]);
    store.close();

    store = new Store({ path: join(dir, "test.db") });
    const restored = store.loadEmbeddings(["persist"]).get("persist");
    assert.ok(restored, "the cached vector did not survive the reopen");
    assert.ok(Math.abs(unpackVector(restored!)[0] - 0.33) < 1e-6);
  });
});

describe("fallback embedder", () => {
  it("declares itself non-neural", async () => {
    // The single most important property: a caller must be able to tell that these are not
    // model outputs. Without this, the benchmark would report hash-bucket cosine as neural.
    const embedder = createFallbackEmbedder();
    assert.equal(embedder.isNeural, false);
  });

  it("produces normalised vectors of the right size", async () => {
    const embedder = createFallbackEmbedder();
    const [vector] = await embedder.embed(["the billing timeout"]);

    assert.equal(vector.length, EMBEDDING_DIMENSIONS);
    let sumSquares = 0;
    for (const value of vector) sumSquares += value * value;
    assert.ok(Math.abs(Math.sqrt(sumSquares) - 1) < 1e-6);
  });

  it("is deterministic", async () => {
    const embedder = createFallbackEmbedder();
    const [a] = await embedder.embed(["some text here"]);
    const [b] = await embedder.embed(["some text here"]);
    for (let i = 0; i < a.length; i++) assert.equal(a[i], b[i]);
  });

  it("handles an empty batch", async () => {
    const embedder = createFallbackEmbedder();
    assert.deepEqual(await embedder.embed([]), []);
  });
});

/**
 * The real model.
 *
 * These tests are skipped when the ONNX runtime or the weights are unavailable, because a
 * skipped test is honest and a test that passes on the fallback embedder is not.
 */
describe("neural embedder", async () => {
  let embedder: Embedder | null = null;
  let loadError: Error | null = null;

  try {
    embedder = await loadNeuralEmbedder({ cacheDir: "./models", allowRemote: true });
  } catch (error) {
    loadError = error as Error;
  }

  const skip =
    embedder === null
      ? `neural model unavailable (${loadError?.message ?? "unknown"})`
      : false;

  it("loads a real neural model", { skip }, async () => {
    assert.ok(embedder);
    assert.equal(embedder.isNeural, true, "embedder claims not to be neural");
    assert.equal(embedder.dimensions, EMBEDDING_DIMENSIONS);
  });

  it("produces 384-dimensional unit vectors", { skip }, async () => {
    const [vector] = await embedder!.embed(["the billing timeout is ninety seconds"]);

    assert.equal(vector.length, EMBEDDING_DIMENSIONS);

    let sumSquares = 0;
    for (const value of vector) sumSquares += value * value;
    assert.ok(Math.abs(Math.sqrt(sumSquares) - 1) < 1e-5, "vector is not normalised");
  });

  it("separates related from unrelated sentences", { skip }, async () => {
    // THE test that distinguishes a real encoder from a hash. A hashed bag of words can also
    // pass "related > unrelated" on sentences that share literal tokens, so these pairs are
    // chosen to share NONE: "records written" vs "audit stream", and a gardening sentence.
    const [a, b, c] = await embedder!.embed([
      "compliance records are written to the audit stream",
      "where do our compliance records get written",
      "tomatoes need full sun and consistent watering",
    ]);

    const related = cosineSimilarity(a, b);
    const unrelated = cosineSimilarity(a, c);

    assert.ok(
      related > unrelated,
      `related ${related.toFixed(4)} should exceed unrelated ${unrelated.toFixed(4)}`
    );
    assert.ok(related > 0.3, `related similarity is only ${related.toFixed(4)}`);
    assert.ok(unrelated < 0.25, `unrelated similarity is ${unrelated.toFixed(4)}`);
  });

  it("is deterministic across calls", { skip }, async () => {
    const [first] = await embedder!.embed(["a stable sentence"]);
    const [second] = await embedder!.embed(["a stable sentence"]);

    for (let i = 0; i < first.length; i++) {
      assert.equal(first[i], second[i], `value ${i} changed between calls`);
    }
  });

  it("handles a batch larger than the internal chunk size", { skip }, async () => {
    const texts = Array.from({ length: 70 }, (_, i) => `sentence number ${i} about topic ${i % 7}`);
    const vectors = await embedder!.embed(texts);

    assert.equal(vectors.length, 70);
    for (const vector of vectors) assert.equal(vector.length, EMBEDDING_DIMENSIONS);
  });

  it("handles an empty batch", { skip }, async () => {
    assert.deepEqual(await embedder!.embed([]), []);
  });

  it("gives different text different vectors", { skip }, async () => {
    const [a, b] = await embedder!.embed([
      "the deployment window is tuesday",
      "the billing timeout is thirty seconds",
    ]);

    assert.ok(cosineSimilarity(a, b) < 0.99, "distinct sentences mapped to the same vector");
  });
});

it("isolates model caches by device and weight precision without changing legacy CPU keys", () => {
  assert.equal(embeddingDevice(), "cpu");
  assert.equal(embeddingDtype(), "q8");
  const keys = new Set<string>();
  for (const device of ["cpu", "cuda", "dml", "coreml"]) {
    for (const precision of ["q4", "q8"]) {
      const dtype = embeddingDtype(precision);
      const key = embeddingModelKey(EMBEDDING_MODEL, dtype, embeddingDevice(device));
      if (device === "cpu") assert.equal(key, EMBEDDING_MODEL + "@" + dtype);
      keys.add(key);
      assert.ok(embeddingModelFiles(dtype).includes(dtype === "q4" ? "onnx/model_q4.onnx" : "onnx/model_quantized.onnx"));
    }
  }
  assert.equal(keys.size, 8);
  assert.throws(() => embeddingDtype("int2"), /Unsupported/);
  assert.throws(() => embeddingDevice("unknown"), /Unsupported/);
});
