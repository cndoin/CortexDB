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

import { search } from "../src/mcp/handlers.js";

test("a name match alone does not establish the requested property", async () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    service.bulkLoad([{ id: "name", content: "The user’s name is Morgan Lee. 用户姓名是李明。" },
      { id: "other", content: "Alex Kim’s middle name is Robin. 王芳的血型是 B 型。" }]);
    for (const mode of ["blended", "routed"]) {
      for (const query of ["What is Morgan Lee’s middle name?", "李明的血型是什么？"]) {
        const result = await search({ query, mode }, { service, now: Date.now() });
        assert.equal(result.answerability.verdict, "INSUFFICIENT");
        assert.match(result.answerability.summary, /attribute/);
      }
    }
    service.bulkLoad([{ id: "birth", content: "Morgan Lee’s middle name is Robin. Morgan’s job_title is director. 李明的血型是 A 型。" }]);
    for (const query of ["What is Morgan Lee’s middle name?", "李明的血型是什么？",
      "What is Morgan’s current job title as of 2025-01-01?", "What is Morgan’s name and where does Morgan live?"]) {
      const result = await search({ query }, { service, now: Date.now() });
      assert.doesNotMatch(result.answerability.summary, /attribute/);
    }
  } finally {
    service.close();
  }
});

test("search verdict and ranking share the same snapshot across an intervening write", async () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  try {
    service.bulkLoad([{ id: "a", content: "Morgan Lee’s middle name is Robin." }]);
    const query = "What is Morgan Lee’s middle name?";
    const ctx = { service, now: Date.now() };
    const pending = search({ query, mode: "blended" }, ctx);
    service.bulkLoad([{ id: "a", content: "Morgan Lee lives in Zurich." }]);
    const result = await pending;
    assert.match(result.ranked[0].content, /Robin/);
    assert.doesNotMatch(result.answerability.summary, /attribute/);
    const next = await search({ query, mode: "blended" }, { service, now: Date.now() });
    assert.equal(next.answerability.verdict, "INSUFFICIENT");
    assert.ok(next.answerability.missing_terms.includes("middle"));
  } finally {
    service.close();
  }
});

test("specific detail requests require evidence alongside the topic", async () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  const query = "What specific feedback did we receive after the atlas migration?";
  try {
    service.bulkLoad([{ id: "topic", content: "The Atlas migration started yesterday." },
      { id: "other", content: "Feedback about the payroll interface was positive." }]);
    const ask = () => search({ query, mode: "routed" }, { service, now: Date.now() });
    assert.equal((await ask()).answerability.verdict, "WEAK");
    service.bulkLoad([{ id: "both", content: "Feedback on the Atlas migration mentioned high latency." }]);
    assert.doesNotMatch((await ask()).answerability.summary, /requested detail/);
  } finally {
    service.close();
  }
});
