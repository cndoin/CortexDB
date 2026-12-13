import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService } from "../src/storage/service.js";
import { hanBM25 } from "../src/engine/han-bm25.js";

test("Chinese entity retrieval respects scopes, visibility, explicit routes and snapshot replacement", async () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  const opts = { hanBM25: true, topic: "work", topK: 3 };
  const query = "上海港口";
  try {
    service.bulkLoad([
      { id: "a", content: "港口海上", topic: "work" },
      { id: "b", content: "上海港口", topic: "work" },
      { id: "c", content: "上海港口", topic: "home" },
      {
        id: "d",
        content: "上海港口",
        topic: "work",
        valid_from: "2099-01-01T00:00:00Z",
      },
    ]);
    const active = (plan: { reasons: string[] }) =>
      plan.reasons.some((reason) => reason.startsWith("Han BM25"));
    const result = await service.executeRoute(query, opts);
    assert.ok(active(result.plan), JSON.stringify(result.plan));
    assert.deepEqual(
      result.ranked.map((row) => row.node.id),
      ["b", "a"],
    );
    for (const extra of [
      { hanBM25: false },
      { router: { force: "lexical" as const } },
      { asOf: 1 },
    ]) {
      assert.ok(
        !active(
          (await service.executeRoute(query, { ...opts, ...extra })).plan,
        ),
      );
    }
    const { nodes } = await service.executeRoute(query, { hanBM25: true });
    assert.equal(
      hanBM25(nodes, "harbour", () => true),
      undefined,
    );
    assert.deepEqual(
      hanBM25(nodes, query, () => false),
      [],
    );
    service.bulkLoad([{ id: "e", content: "深圳机场", topic: "work" }]);
    assert.equal(
      (await service.executeRoute("深圳机场", { hanBM25: true })).ranked[0].node
        .id,
      "e",
    );
  } finally {
    service.close();
  }
});

test("low memory mode keeps the original retrieval path", async () => {
  const service = new MemoryService({ dbPath: ":memory:", lowMemory: true });
  try {
    service.bulkLoad([{ id: "a", content: "上海港口" }]);
    const result = await service.executeRoute("上海港口", { hanBM25: true });
    assert.ok(
      !result.plan.reasons.some((reason) => reason.startsWith("Han BM25")),
    );
  } finally {
    service.close();
  }
});

test("posting bounds preserve fallback and packed ordinals do not truncate frequent terms", () => {
  const node = (content: string) =>
    ({ content }) as import("../src/engine/types.js").MemoryNode;
  const nodes = new Map([
    ["long", node("深圳".repeat(70_000))],
    ["other", node("上海")],
  ]);
  assert.equal(hanBM25(nodes, "深圳", () => true)?.[0].id, "long");
  const large = new Map([["large", node("城".repeat(262_145))]]);
  assert.equal(
    hanBM25(large, "城市", () => true),
    undefined,
  );
  assert.equal(
    hanBM25(large, "城市", () => true),
    undefined,
  );
});
