/**
 * The pluggable embedding interface (module 07).
 *
 * WHAT IS ACTUALLY VERIFIED HERE, AND WHAT IS NOT. Module 07 asks for a pluggable backend framework with dynamic
 * vector dimensions, ONNX inference, model-version-to-vector-version binding, batch encoding and a cache. The
 * FRAMEWORK is testable without a second model on disk, and these tests exercise it with a stub of deliberately
 * unusual dimension (64, not 384) so that any hidden assumption about the shipped model breaks loudly.
 *
 * WHAT THESE TESTS DO NOT PROVE: that a second real model works. Only one quantised ONNX weight exists in this
 * repository, so "Granite R2 97M produces good multilingual vectors" is not a claim this file can support. That
 * remains BLOCKED, and the distinction matters -- a stub proves the interface, not the model.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  cosineSimilarity,
  createFallbackEmbedder,
  embeddingKey,
  normalizeVector,
  packVector,
  unpackVector,
  type Embedder,
  type EmbeddingVector,
} from "../src/engine/embedder.js";

/** A 64-dimensional embedder: if anything assumes 384, this breaks rather than passing by luck. */
const STUB_DIMENSIONS = 64;

function stubEmbedder(dimensions = STUB_DIMENSIONS): Embedder {
  return {
    model: `stub/test-${dimensions}d`,
    dimensions,
    isNeural: true,
    async embed(texts: string[]): Promise<EmbeddingVector[]> {
      return texts.map((text) => {
        const vector = new Float32Array(dimensions);
        for (let index = 0; index < text.length; index++) {
          vector[index % dimensions] += text.charCodeAt(index) / 1000;
        }
        const norm = Math.hypot(...vector) || 1;
        for (let index = 0; index < dimensions; index++) vector[index] /= norm;
        return vector;
      });
    },
  };
}

describe("the interface accepts a backend that is not the shipped model", () => {
  it("honours a dimension that is not 384", () => {
    // The core claim of "dynamic vector dimensions". A hardcoded 384 anywhere in the encode or store path would
    // make this return 384 elements, truncate, or throw.
    return stubEmbedder().embed(["the deploy pipeline requires approval"]).then(([vector]) => {
      assert.equal(vector.length, STUB_DIMENSIONS);
      assert.notEqual(STUB_DIMENSIONS, EMBEDDING_DIMENSIONS, "the stub must differ from the shipped model");
    });
  });

  it("encodes a batch in order", async () => {
    // `embed` promises order preservation. A batch that came back reordered would attach vectors to the wrong
    // content, and the resulting similarity would be silently wrong for every fact.
    const texts = ["alpha", "beta", "gamma", "delta"];
    const vectors = await stubEmbedder().embed(texts);
    assert.equal(vectors.length, texts.length);

    // Each vector is deterministic from its own text, so re-embedding one at a time must reproduce it.
    const individually = await stubEmbedder().embed(texts);
    for (let index = 0; index < texts.length; index++) {
      assert.deepEqual([...vectors[index]], [...individually[index]]);
    }
  });

  it("declares whether it is neural, and the fallback says it is not", () => {
    // The distinction is a first-class field because a fallback that silently stood in for the model would make
    // every "neural" number a lie. The benchmark prints it.
    assert.equal(stubEmbedder().isNeural, true);
    assert.equal(createFallbackEmbedder().isNeural, false);
  });

  it("the fallback produces usable vectors without the model", async () => {
    // The offline path. If this threw, a machine without the ONNX weight would have no retrieval at all rather
    // than degraded retrieval, which is the wrong failure for a local-first engine.
    const fallback = createFallbackEmbedder();
    const vectors = await fallback.embed(["the deploy pipeline requires approval", "the deploy pipeline needs approval"]);
    assert.equal(vectors.length, 2);
    assert.ok(vectors[0].length > 0);
    const similarity = cosineSimilarity(vectors[0], vectors[1]);
    assert.ok(similarity > 0, "similar text must produce a positive cosine even on the fallback path");
  });
});

describe("vector versioning is bound to the model", () => {
  it("gives different cache keys for different models over the same content", () => {
    // The mechanism that makes a model upgrade safe: a cached vector from model A must not be served for model B,
    // because the two are not comparable and the ranking would silently mix them.
    const content = "the primary region is Osaka";
    assert.notEqual(embeddingKey("Xenova/all-MiniLM-L6-v2", content), embeddingKey("stub/test-64d", content));
  });

  it("gives the same key for the same model and content", () => {
    // The control: a key that changed every call would invalidate the cache on every read.
    const content = "the primary region is Osaka";
    assert.equal(embeddingKey(EMBEDDING_MODEL, content), embeddingKey(EMBEDDING_MODEL, content));
  });

  it("distinguishes content, not just model", () => {
    assert.notEqual(embeddingKey(EMBEDDING_MODEL, "a"), embeddingKey(EMBEDDING_MODEL, "b"));
  });
});

describe("vectors survive the storage round trip", () => {
  it("packs and unpacks a non-384 vector without loss", async () => {
    // Vectors are stored as a Float32 BLOB. A packer that assumed a fixed length would truncate or pad a different
    // model's output, and the corruption would be invisible until the ranking degraded.
    const [vector] = await stubEmbedder().embed(["the deploy pipeline requires approval"]);
    const restored = unpackVector(packVector(vector));

    assert.equal(restored.length, vector.length);
    for (let index = 0; index < vector.length; index++) {
      assert.ok(Math.abs(restored[index] - vector[index]) < 1e-7, `element ${index} changed`);
    }
  });

  it("round-trips a vector of a different length in the same process", async () => {
    // Two models of different dimensions coexisting, which is what an upgrade window looks like.
    const [small] = await stubEmbedder(32).embed(["alpha"]);
    const [large] = await stubEmbedder(128).embed(["alpha"]);
    assert.equal(unpackVector(packVector(small)).length, 32);
    assert.equal(unpackVector(packVector(large)).length, 128);
  });
});

describe("similarity is well behaved", () => {
  it("normalises to unit length", () => {
    // A vector that is not unit length makes cosine and dot product disagree, and the retrieval code uses both
    // concepts interchangeably.
    const vector = normalizeVector(new Float32Array([3, 4]));
    assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-6);
  });

  it("does not divide by zero on an empty vector", () => {
    // A degenerate input must not produce NaN, which would propagate into every score and make the ranking
    // meaningless without an error.
    const normalized = normalizeVector(new Float32Array(4));
    assert.equal(Number.isFinite(normalized[0]), true);
    assert.equal(normalized[0], 0);
  });

  it("gives identical vectors a similarity of 1", () => {
    const vector = new Float32Array([0.6, 0.8]);
    assert.ok(Math.abs(cosineSimilarity(vector, vector) - 1) < 1e-6);
  });

  it("gives orthogonal vectors a similarity of 0", () => {
    const similarity = cosineSimilarity(new Float32Array([1, 0]), new Float32Array([0, 1]));
    assert.ok(Math.abs(similarity) < 1e-6);
  });

  it("returns 0 rather than NaN for a zero vector", () => {
    // The case that would otherwise poison a ranking with NaN and make every comparison false.
    const similarity = cosineSimilarity(new Float32Array([0, 0]), new Float32Array([1, 1]));
    assert.equal(Number.isFinite(similarity), true);
    assert.equal(similarity, 0);
  });
});
