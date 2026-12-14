import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createOpenAICompatibleEmbedder,
  createRegisteredEmbedder,
  EMBEDDING_MODEL_CATALOG,
  listEmbedderBackends,
  lookupEmbeddingModel,
  registerEmbedderBackend,
  unregisterEmbedderBackend,
  warmupEmbedder,
} from "../src/engine/embedder-registry.js";
import { createFallbackEmbedder } from "../src/engine/embedder.js";

describe("embedding model catalog & plugin registry", () => {
  it("lists candidate models with dimensions and license metadata", () => {
    assert.ok(EMBEDDING_MODEL_CATALOG.length >= 6);
    const qwen = lookupEmbeddingModel("onnx-community/Qwen3-Embedding-0.6B-ONNX");
    assert.equal(qwen?.dimensions, 1024);
    assert.equal(qwen?.codeOptimized, true);
    assert.equal(lookupEmbeddingModel("nonexistent"), undefined);
  });

  it("registers, invokes, and unregisters custom embedder backends", async () => {
    registerEmbedderBackend("test-stub", () => createFallbackEmbedder());
    try {
      assert.ok(listEmbedderBackends().includes("test-stub"));
      const emb = await createRegisteredEmbedder("test-stub");
      const warm = await warmupEmbedder(emb);
      assert.equal(warm.dimensions, 384);
      assert.ok(warm.tookMs >= 0);
    } finally {
      assert.equal(unregisterEmbedderBackend("test-stub"), true);
    }
    assert.throws(() => registerEmbedderBackend("BAD NAME!", () => createFallbackEmbedder()), /Invalid/);
    await assert.rejects(() => createRegisteredEmbedder("missing-backend"), /Unknown embedder backend/);
  });

  it("calls an OpenAI-compatible endpoint, orders by index, and normalizes vectors", async () => {
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      // Return reversed order to verify sorting by index
      const data = body.input.map((_t, i) => ({
        index: body.input.length - 1 - i,
        embedding: [3, 4, 0, 0],
      }));
      return new Response(JSON.stringify({ data }), { status: 200 });
    };
    const embedder = createOpenAICompatibleEmbedder({
      baseUrl: "http://127.0.0.1:11434/v1/",
      model: "qwen3-embedding",
      dimensions: 4,
      apiKey: "test-key",
      batchSize: 2,
      fetchImpl: mockFetch,
    });
    assert.deepEqual(await embedder.embed([]), []);
    const vecs = await embedder.embed(["a", "b", "c"]);
    assert.equal(vecs.length, 3);
    assert.ok(Math.abs(vecs[0][0] - 0.6) < 1e-6);
    assert.ok(Math.abs(vecs[0][1] - 0.8) < 1e-6);

    assert.throws(() => createOpenAICompatibleEmbedder({ baseUrl: "file:///etc/passwd", model: "m", dimensions: 4 }), /http:/);
    assert.throws(() => createOpenAICompatibleEmbedder({ baseUrl: "not-a-url", model: "m", dimensions: 4 }), /Invalid/);
    assert.throws(() => createOpenAICompatibleEmbedder({ baseUrl: "http://127.0.0.1/v1", model: "", dimensions: 4 }), /non-empty/);
    assert.throws(() => createOpenAICompatibleEmbedder({ baseUrl: "http://127.0.0.1/v1", model: "m", dimensions: 0 }), /positive integer/);

    const badFetch: typeof fetch = async () => new Response("server error", { status: 500 });
    const failing = createOpenAICompatibleEmbedder({ baseUrl: "http://127.0.0.1/v1", model: "m", dimensions: 4, fetchImpl: badFetch });
    await assert.rejects(() => failing.embed(["x"]), /HTTP 500/);
  });
});


describe("HTTP embedding integrity", () => {
  const options = { baseUrl: "http://127.0.0.1:11434/v1", model: "m", dimensions: 2 };
  it("rejects duplicate indices instead of assigning embeddings to the wrong texts", async () => {
    const embedder = createOpenAICompatibleEmbedder({ ...options, fetchImpl: async () =>
      Response.json({ data: [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [0, 1] }] }) });
    await assert.rejects(embedder.embed(["a", "b"]), /duplicate indices/);
  });
  it("validates zero and Float32-overflow vectors", async () => {
    for (const vector of [[0, 0], [1e100, 1]]) {
      const embedder = createOpenAICompatibleEmbedder({ ...options, fetchImpl: async () =>
        Response.json({ data: [{ index: 0, embedding: vector }] }) });
      await assert.rejects(embedder.embed(["a"]), /zero vector|Float32 range/);
    }
  });
  it("keeps cache identities distinct across servers and dimensionalities", () => {
    const first = createOpenAICompatibleEmbedder(options);
    assert.notEqual(first.model, createOpenAICompatibleEmbedder({ ...options, baseUrl: "http://127.0.0.1:1234/v1" }).model);
    assert.notEqual(first.model, createOpenAICompatibleEmbedder({ ...options, dimensions: 3 }).model);
    assert.equal(first.model, createOpenAICompatibleEmbedder({ ...options, apiKey: "changed" }).model);
  });
  it("rejects unsafe URL components and invalid batch or timeout settings", () => {
    assert.throws(() => createOpenAICompatibleEmbedder({ ...options, baseUrl: "http://user:pass@localhost/v1" }), /credentials/);
    assert.throws(() => createOpenAICompatibleEmbedder({ ...options, batchSize: NaN }), /batchSize/);
    assert.throws(() => createOpenAICompatibleEmbedder({ ...options, timeoutMs: Infinity }), /timeoutMs/);
  });
});
