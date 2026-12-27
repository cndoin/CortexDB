import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { auditTaskReviews } from "../src/storage/candidate-review.js";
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

test("reviewed runtime-specific fixes stay out of general recall and expire with their evidence", async t => {
  const { service, call } = setup(t);
  const task_id = randomUUID();
  const runtime = { engine: "node", version: "22.1", os: "linux" };
  const base = { task_id, task_stage: "fix", request_id: randomUUID(), content: "Use the compatible runtime adapter" };
  for (const invalid of [{}, { version: "22" }, { engine: "*" }, { unknown: "linux" }]) {
    await assert.rejects(call("candidate_submit", { ...base, runtime: invalid }), /runtime/);
  }
  await assert.rejects(call("candidate_submit", { ...base, task_id: undefined, task_stage: undefined, runtime }), /requires/);
  const { id } = await call("candidate_submit", { ...base, runtime });
  await assert.rejects(call("candidate_submit", { ...base, runtime: { os: "linux" } }), /different/);
  const { node_id } = await call("candidate_review", { id, decision: "approve", evidence: [{ kind: "test", ref: "adapter suite" }] });
  assert.ok(node_id);
  assert.equal(service.indexed.nodes.has(String(node_id)), false);
  const read = async (pins?: object, days = 0) => (await manage({ op: "task_history", task_id, runtime: pins },
    { service, now: Date.now() + days * 86400000 }) as { entries: unknown[] }).entries.length;
  assert.equal(await read(), 0);
  assert.equal(await read({ ...runtime, version: "22.2" }), 0);
  assert.equal(await read({ ...runtime, arch: "arm64" }), 1);
  assert.equal(await read(runtime, 91), 0);
  assert.deepEqual(auditTaskReviews(service, Date.now()), { checked: 1, changed: 0, stale: 0, examples: [] });
  assert.deepEqual(auditTaskReviews(service, Date.now() + 91 * 86400000),
    { checked: 1, changed: 0, stale: 1, examples: [{ node_id, reason: "stale" }] });
  service.upsert({ id: String(node_id), session_id: "task:" + task_id, content: base.content });
  assert.equal(await read(runtime), 0);
  assert.equal(auditTaskReviews(service, Date.now()).changed, 1);
});

test("low-memory task filtering keeps mandatory guardrails and excludes scoped fixes", t => {
  const service = new MemoryService({ dbPath: ":memory:", lowMemory: true });
  t.after(() => service.close());
  const session_id = "scoped-task:" + randomUUID();
  service.upsert({ id: "fix", session_id, content: "Specific fix" });
  service.upsert({ id: "rule", session_id, content: "Keep backups", is_guardrail: true });
  assert.equal(service.indexed.nodes.has("fix"), false);
  assert.equal(service.indexed.nodes.has("rule"), true);
});

test("explicit entity IDs group aliases only for the requested conflict report", async t => {
  const { service, call } = setup(t);
  service.upsert({ content: "Gateway timeout is 10 seconds." });
  service.upsert({ content: "Ingress timeout is 30 seconds." });
  const entities = [{ id: "edge-1", aliases: ["gateway", "INGRESS"] }];
  const report = async (fields = {}) => (await call("conflicts", fields)).conflicts as unknown[];
  assert.equal((await report()).length, 0);
  assert.equal((await report({ entities })).length, 1);
  assert.equal((await report()).length, 0);
  service.upsert({ content: "Gateways timeout is 20 seconds." });
  assert.equal((await report({ entities })).length, 1);
  assert.equal((await report({ entities: [] })).length, (await report()).length);
  for (const invalid of [null, [null], [...entities, ...entities], [{ id: "x" }],
    [{ id: "x", aliases: [" "] }], [...entities, { id: "ingress", aliases: [] }]]) {
    await assert.rejects(report({ entities: invalid }), /entit|alias/);
  }
});

test("project entity directories reject stale writes, stay isolated and rotate with encrypted data", async t => {
  const { readEntities, saveEntities } = await import("../src/storage/entity-directory.js");
  const { rotateKey } = await import("../src/storage/rotation.js");
  const { permitsProjectTool } = await import("../src/mcp/tenancy.js");
  const { decryptText } = await import("../src/storage/encryption.js");
  const key = Buffer.alloc(32, 11);
  const next = Buffer.alloc(32, 12);
  const service = new MemoryService({ dbPath: ":memory:", encryptionKey: key });
  t.after(() => service.close());
  const other = setup(t);
  for (const role of ["reader", "writer", "admin"] as const) {
    assert.equal(permitsProjectTool(role, "memory_manage", { op: "entity_save" }), role === "admin");
    assert.ok(permitsProjectTool(role, "memory_manage", { op: "entity_list" }));
  }
  const entities = [{ id: "gateway", aliases: ["ingress"] }];
  assert.throws(() => saveEntities(service, { revision: 0 }), /required/);
  assert.throws(() => saveEntities(service, { revision: 0, entities: [{ id: "x", aliases: ["a,b"] }] }), /separator/);
  assert.deepEqual(saveEntities(service, { entities, revision: 0 }), { entities, revision: 1 });
  assert.deepEqual(saveEntities(service, { entities, revision: 1 }), readEntities(service));
  assert.throws(() => saveEntities(service, { entities: [], revision: 0 }), /changed/);
  assert.deepEqual(await other.call("entity_list"), { revision: 0, entities: [] });
  assert.deepEqual(await other.call("entity_save", { revision: 0, entities }), { revision: 1, entities });
  assert.deepEqual(await other.call("entity_save", { revision: 1, entities: [] }), { revision: 2, entities: [] });
  const db = service.store.db;
  const payload = () => db.prepare("SELECT payload FROM entity_directory").pluck().get() as string;
  assert.doesNotMatch(payload(), /ingress/);
  assert.throws(() => rotateKey(db, next, key));
  assert.equal(rotateKey(db, key, next).entityDirectory, true);
  assert.deepEqual(JSON.parse(decryptText(payload(), next)), entities);
});

test("delayed candidate approval requires fresh user confirmation against a newer authoritative contradiction", async t => {
  const service = new MemoryService({ dbPath: ":memory:" });
  t.after(() => service.close());
  const now = Date.now();
  const call = async (op:string, fields:Record<string,unknown>, at:number) =>
    await manage({ op, ...fields }, { service, now: at }) as Record<string,unknown>;
  const submit = await call("candidate_submit", {
    request_id: randomUUID(), content: "Gateway timeout is 30 seconds.",
    evidence: [{kind:"test", ref:"old integration test"}],
  }, now - 5000);
  service.pinClock(now - 2000);
  const authoritative = service.upsert({content:"Gateway timeout is 90 seconds.", source:"USER_STATED"});
  const before = service.stats();
  const stale = await call("candidate_review", {id:submit.id, decision:"approve"}, now);
  assert.equal(stale.state,"pending");
  assert.match(String(stale.reason), /Newer user-stated/);
  assert.deepEqual(service.stats(),before);
  const oldConfirmation = await call("candidate_review", {id:submit.id, decision:"approve", evidence:[
    {kind:"user", ref:"old message", at:new Date(now-3000).toISOString()},
  ]}, now);
  assert.equal(oldConfirmation.state,"pending");
  const accepted = await call("candidate_review", {id:submit.id, decision:"approve", evidence:[
    {kind:"user", ref:"new message"},
  ]}, now);
  assert.equal(accepted.state,"approved");
  assert.equal(service.store.getNode(authoritative.node.id)?.invalidated_at,null);
  assert.equal(service.store.getNode(String(accepted.node_id))?.source_authority,"AI_INFERRED");
});

test("newer compatible or closed assertions do not incorrectly block candidate approval", async t => {
  const service = new MemoryService({dbPath:":memory:"});
  t.after(()=>service.close());
  const now=Date.now();
  const call=async(op:string,fields:Record<string,unknown>, at:number)=> await manage({op,...fields},{service,now:at}) as Record<string,unknown>;
  const candidate=await call("candidate_submit",{request_id:randomUUID(),content:"Gateway timeout is 30 seconds.",
    evidence:[{kind:"test",ref:"integration test"}]},now-5000);
  service.pinClock(now-2000);
  service.upsert({content:"Gateway timeout is 30000 ms.",source:"USER_STATED"});
  service.upsert({content:"Gateway timeout is 90 seconds.",source:"USER_STATED",valid_to:new Date(now-1000).toISOString()});
  service.upsert({content:"Worker timeout is 90 seconds.",source:"USER_STATED"});
  const result=await call("candidate_review",{id:candidate.id,decision:"approve"},now);
  assert.equal(result.state,"approved");
});
