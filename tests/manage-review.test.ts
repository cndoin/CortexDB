import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { manage } from "../src/mcp/handlers.js";
import { MemoryService } from "../src/storage/service.js";

function setup(t: import("node:test").TestContext) {
  const service = new MemoryService({ dbPath: ":memory:" });
  t.after(() => service.close());
  const call = async (op: string, fields: Record<string, unknown> = {}) =>
    await manage({ op, ...fields }, { service, now: Date.now() }) as Record<string, unknown>;
  return { service, call };
}

test("management statistics count every literal topic including inherited property names", async t => {
  const { service, call } = setup(t);
  service.bulkLoad(["constructor", "__proto__", "constructor", ""].map((topic, i) =>
    ({ id: String(i), content: "sample " + i, topic })));
  const result = await call("stats", { topics: true });
  assert.deepEqual(result.by_topic, { constructor: 2, ["__proto__"]: 1, "(none)": 1 });
});

test("management validates route feedback and deduplicates request IDs", async t => {
  const { call } = setup(t);
  const vote = { request_id: randomUUID(), query: "billing region", path: "lexical", helpful: false };
  for (const patch of [{ query: null }, { query: " " }, { query: "a".repeat(4097) },
    { path: "unknown" }, { request_id: null }, { request_id: "bad" }, { helpful: 1 }]) {
    await assert.rejects(call("route_feedback", { ...vote, ...patch }), /must/);
  }
  assert.equal((await call("route_feedback", vote)).recorded, true);
  assert.equal((await call("route_feedback", { ...vote, request_id: vote.request_id.toUpperCase() })).recorded, false);
  await assert.rejects(call("route_feedback", { ...vote, helpful: true }), /different/);
});

test("review pagination, evidence validation and decision replay through the actual tool", async t => {
  const { call } = setup(t);
  const submit = { request_id: randomUUID(), content: "The gateway uses port 7001." };
  for (const patch of [{ content: " " }, { topic: 5 }, { provenance: "" }, { evidence: {} },
    { evidence: Array(9).fill({}) }, { evidence: [null] }, { evidence: [1] }, { evidence: [[]] },
    { evidence: [{ kind: "commit", ref: " " }] }, { evidence: [{ kind: "test", ref: "spec", at: 1 }] }]) {
    await assert.rejects(call("candidate_submit", { ...submit, ...patch }), /must|evidence/i);
  }
  for (const fields of [{ after: 1 }, { after: "x".repeat(37) }, { limit: "2" },
    { limit: 0 }, { limit: 1.5 }, { limit: 101 }, { state: "any" }]) {
    await assert.rejects(call("candidate_list", fields), /pagination|state/);
  }
  const first = await call("candidate_submit", submit);
  const second = await call("candidate_submit", { ...submit, request_id: randomUUID(), content: "Use Osaka." });
  const page = await call("candidate_list", { limit: 1 });
  assert.ok(page.next);
  const last = await call("candidate_list", { after: page.next, limit: 1 });
  assert.equal(last.next, null);
  assert.deepEqual([page.next, (last.entries as { id: string }[])[0].id], [first.id, second.id].sort());
  const review = (decision: string) => call("candidate_review", { decision, id: first.id });
  await assert.rejects(review("maybe"), /decision/);
  assert.equal((await review("approve")).state, "pending");
  assert.equal((await review("reject")).state, "rejected");
  assert.equal((await review("reject")).state, "rejected");
  await assert.rejects(review("approve"), /different/);
  assert.equal((await call("candidate_review", { id: second.id, decision: "approve",
    evidence: [{ kind: "user", ref: "confirmation" }] })).state, "approved");
  assert.equal((await call("candidate_list", { state: "approved" })).next, null);
});

test("task history requires matching approval receipts and current facts, in commit order", async t => {
  const { service, call } = setup(t);
  const task_id = randomUUID();
  const read = (options = {}) => call("task_history", { task_id, ...options }) as Promise<{
    entries: { node_id: string; stage: string; content: string }[]; next: number | null;
  }>;
  assert.deepEqual((await read()).entries, []);
  for (const invalid of [{ task_id: "bad" }, { limit: 0 }, { limit: 101 }, { after_commit: -1 }, { after_commit: "1" }]) {
    await assert.rejects(read(invalid), /requires|must/);
  }
  const base = { task_id, request_id: randomUUID(), content: "Plan database upgrade" };
  await assert.rejects(call("candidate_submit", base), /task_stage/);
  await assert.rejects(call("candidate_submit", { ...base, task_stage: "other" }), /task_stage/);
  const plan = await call("candidate_submit", { ...base, task_stage: "plan" });
  await assert.rejects(call("candidate_submit", { ...base, task_stage: "fix" }), /different/);
  service.upsert({ content: "Unreviewed session entry", session_id: "task:" + task_id });
  assert.deepEqual((await read()).entries, []);
  const approve = (id: unknown) => call("candidate_review", {
    id, decision: "approve", evidence: [{ kind: "user", ref: "reviewer-only citation" }],
  });
  await approve(plan.id);
  for (const stage of ["failure", "cause", "fix", "verification", "outcome"]) {
    const row = await call("candidate_submit", { task_id, task_stage: stage, request_id: randomUUID(), content: "Record " + stage });
    await approve(row.id);
  }
  assert.deepEqual((await read({ task_id: randomUUID() })).entries, []);
  const first = await read({ limit: 3 });
  assert.deepEqual(first.entries.map(item => item.stage), ["plan", "failure", "cause"]);
  assert.ok(first.next);
  const second = await read({ limit: 3, after_commit: first.next });
  assert.deepEqual(second.entries.map(item => item.stage), ["fix", "verification", "outcome"]);
  assert.equal(second.next, null);
  assert.doesNotMatch(JSON.stringify(await read()), /reviewer-only|Unreviewed/);
  service.upsert({ content: "New plan", replaces: [first.entries[0].node_id] });
  service.store.db.prepare("UPDATE memory_nodes SET archived_at=? WHERE id=?")
    .run(new Date().toISOString(), first.entries[1].node_id);
  assert.deepEqual((await read()).entries.map(item => item.stage), ["cause", "fix", "verification", "outcome"]);
  service.upsert({ id: second.entries[0].node_id, session_id: "task:" + task_id, content: "Replacement text not reviewed" });
  assert.deepEqual((await read()).entries.map(item => item.stage), ["cause", "verification", "outcome"]);
});
