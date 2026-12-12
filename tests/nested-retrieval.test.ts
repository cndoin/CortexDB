import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryService } from "../src/storage/service.js";
import { nestedRelation } from "../src/engine/router.js";

test("nested lookups follow transient links without crossing scopes or writing edges", async () => {
  assert.ok(nestedRelation("项目的负责人所在的部门"));
  assert.ok(!nestedRelation("owner of Railgate"));
  const service = new MemoryService({ dbPath: ":memory:" });
  const query = "What is the location of the provider of Railgate?";
  try {
    service.bulkLoad([
      { id: "a", content: "Railgate depends on Arcturus.", topic: "current" },
      { id: "b", content: "Arcturus uses Blueberry.", topic: "current" },
      { id: "c", content: "Blueberry runs in Zurich.", topic: "current" },
      { id: "d", content: "Blueberry runs in Tokyo.", topic: "other" },
      { id: "e", content: "Arcturus used Plum.", topic: "current", valid_from: "2019-01-01", valid_to: "2020-01-01" },
    ]);
    const result = await service.executeRoute(query, { topic: "current" });
    assert.deepEqual(result.ranked.map(r => r.node.id), ["a", "b", "c"]);
    assert.match(result.plan.reasons.join(" "), /rare shared terms/);
    assert.equal(service.indexed.edges.length, 0);
    for (const options of [{ router: { force: "lexical" as const } }, { latencyBudgetMs: 1 }]) {
      const forced = await service.executeRoute(query, { topic: "current", ...options });
      assert.doesNotMatch(forced.plan.reasons.join(" "), /rare shared terms/);
    }
  } finally {
    service.close();
  }
});
