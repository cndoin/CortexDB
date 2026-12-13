import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyMmrDiversity, createHttpReranker, rerankCandidates } from "../src/engine/rerank.js";

describe("MMR diversity deduplication", () => {
  it("demotes near-duplicate facts while preserving distinct evidence and guardrails", () => {
    const items = [
      { id: "a1", score: 0.95, content: "billing service timeout is 90 seconds in production" },
      { id: "a2", score: 0.94, content: "billing service timeout is 90 seconds in production env" },
      { id: "b1", score: 0.85, content: "redis cache invalidates on every ledger write" },
      { id: "g1", score: 0.80, content: "billing service timeout must never be set below 30 seconds", is_guardrail: true },
    ];
    const diverse = applyMmrDiversity(items, { limit: 3, lambda: 0.5 });
    assert.equal(diverse[0].id, "a1");
    assert.ok(diverse.some((x) => x.id === "b1"), "distinct fact should outrank near-duplicate");
    assert.ok(!diverse.slice(0, 2).some((x) => x.id === "a2"), "near-duplicate should be demoted");

    const pureRel = applyMmrDiversity(items, { limit: 2, lambda: 1 });
    assert.deepEqual(pureRel.map((x) => x.id), ["a1", "a2"]);
  });

  it("uses dense embeddings when provided", () => {
    const embeddings = new Map([
      ["x1", Float32Array.of(1, 0)],
      ["x2", Float32Array.of(0.99, 0.14)],
      ["x3", Float32Array.of(0, 1)],
    ]);
    const out = applyMmrDiversity(
      [
        { id: "x1", score: 1.0, content: "first" },
        { id: "x2", score: 0.95, content: "second" },
        { id: "x3", score: 0.80, content: "third" },
      ],
      { limit: 2, lambda: 0.5, embeddings },
    );
    assert.deepEqual(out.map((x) => x.id), ["x1", "x3"]);
  });
});

describe("optional reranker", () => {
  it("reranks candidates via HTTP endpoint and falls back cleanly on error", async () => {
    const reranker = createHttpReranker({
      endpoint: "http://127.0.0.1:8080/rerank",
      model: "bge-reranker-v2-m3",
      fetchImpl: async () =>
        new Response(JSON.stringify({ results: [{ index: 1, relevance_score: 0.99 }, { index: 0, relevance_score: 0.2 }] }), { status: 200 }),
    });
    const res = await rerankCandidates(
      "redis invalidation",
      [
        { id: "d0", score: 0.9, content: "billing timeout" },
        { id: "d1", score: 0.5, content: "redis invalidates on write" },
      ],
      reranker,
    );
    assert.equal(res.applied, true);
    assert.deepEqual(res.items.map((x) => x.id), ["d1", "d0"]);

    const broken = createHttpReranker({
      endpoint: "http://127.0.0.1:8080/rerank",
      model: "bge-reranker-v2-m3",
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    });
    const fallback = await rerankCandidates(
      "redis",
      [
        { id: "d0", score: 0.9, content: "first" },
        { id: "d1", score: 0.5, content: "second" },
      ],
      broken,
    );
    assert.equal(fallback.applied, false);
    assert.match(fallback.fallbackReason ?? "", /HTTP 503/);
    assert.deepEqual(fallback.items.map((x) => x.id), ["d0", "d1"]);

    assert.throws(() => createHttpReranker({ endpoint: "ftp://bad", model: "m" }), /http:/);
    assert.throws(() => createHttpReranker({ endpoint: "not-a-url", model: "m" }), /Invalid/);
    assert.throws(() => createHttpReranker({ endpoint: "http://127.0.0.1:8080/rerank", model: "" }), /non-empty/);

    const single = await rerankCandidates("q", [{ id: "only", score: 1, content: "x" }], reranker);
    assert.equal(single.applied, false);

    const emptyResp = createHttpReranker({
      endpoint: "http://127.0.0.1:8080/rerank",
      model: "m",
      apiKey: "k",
      fetchImpl: async () => new Response(JSON.stringify([]), { status: 200 }),
    });
    const noScores = await rerankCandidates(
      "q",
      [{ id: "a", score: 1, content: "x" }, { id: "b", score: 0.5, content: "y" }],
      emptyResp,
      { topK: 2 },
    );
    assert.equal(noScores.applied, false);
    assert.match(noScores.fallbackReason ?? "", /no valid scores/);

    const badShape = createHttpReranker({
      endpoint: "http://127.0.0.1:8080/rerank",
      model: "m",
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
    });
    const badRes = await rerankCandidates(
      "q",
      [{ id: "a", score: 1, content: "x" }, { id: "b", score: 0.5, content: "y" }],
      badShape,
    );
    assert.equal(badRes.applied, false);
  });
});
