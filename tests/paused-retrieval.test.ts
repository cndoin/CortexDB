import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runStudio } from "../app/lib/studio-library.js";
import { context, history, manage, search } from "../src/mcp/handlers.js";
import { startRestServer } from "../src/mcp/rest.js";
import { MemoryService } from "../src/storage/service.js";

test("approved task history respects Studio pause, including fresh approvals made during a pause", async t => {
  const service = new MemoryService({ dbPath: ":memory:" });
  t.after(() => service.close());
  const task_id = randomUUID(), id = "task:" + task_id;
  const call = (op:string, fields:object = {}) => manage({ op, ...fields }, { service, now: Date.now() + 10 });
  async function add(task_stage:string, content:string) {
    const candidate = await call("candidate_submit", { task_id, task_stage, content, request_id: randomUUID() });
    const approved = await call("candidate_review", {
      id: candidate.id, decision: "approve", evidence: [{ kind: "user", ref: "fixture" }],
    });
    assert.equal(approved.state, "approved");
  }
  const read = () => call("task_history", { task_id, limit: 1 });
  await add("plan", "Saffron project plan");
  assert.match(JSON.stringify(await read()), /Saffron project plan/);
  runStudio(service, { action: "pause", id, version: 0, paused: true });
  await add("fix", "Saffron project fix");
  assert.deepEqual(await read(), { task_id, entries: [], next: null });
  assert.doesNotMatch(JSON.stringify(await call("task_history", { task_id, after_commit: 1 })), /Saffron/);
  runStudio(service, { action: "pause", id, version: 1, paused: false });
  const first = await read();
  assert.match(JSON.stringify(first), /Saffron project plan/);
  assert.ok(first.next);
  assert.match(JSON.stringify(await call("task_history", { task_id, after_commit: first.next })), /Saffron project fix/);
});

for (const lowMemory of [false, true]) {
  test("live REST and MCP readers refresh pause state without restarting, lowMemory=" + lowMemory, async t => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-visibility-"));
    const dbPath = join(dir, "memory.db");
    const owner = new MemoryService({ dbPath, persistGraph: !lowMemory });
    const session_id = "current-chat";
    const marker = "WindsongBeacon";
    const first = owner.upsert({ id: "a", session_id, content: marker + " approved release on Monday." }).node;
    const guard = owner.upsert({ id:"policy", session_id, content:"Never share identifiers.", source:"USER_STATED", is_guardrail:true }).node;
    const publicFact = owner.upsert({ id:"b", session_id:"other", content:"General release plans" }).node;
    owner.recordCausal(publicFact.id, first.id, "SUPPORTS");
    if (!lowMemory) assert.equal(owner.graphCacheStatus().nodes,3);
    const service = new MemoryService({ dbPath, readonly: true, lowMemory, persistGraph: !lowMemory });
    const env = { service, now: Date.now() + 60000 };
    const remote = await startRestServer({ port: 0, context: env });
    t.after(async () => {
      await remote.close();
      service.close();
      owner.close();
      rmSync(dir, { recursive:true, force:true, maxRetries:5 });
    });
    async function post(path:string, body:object) {
      const response = await fetch("http://127.0.0.1:" + remote.port + "/v1/" + path, {
        method:"POST", headers:{ "content-type":"application/json" }, body:JSON.stringify(body),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return text;
    }
    // The wire response echoes the query. Only a real memory contains the
    // original capitalization of the marker.
    const query = { query: marker.toLowerCase(), top_k:5 };
    assert.ok(service.indexed.nodes.has(first.id));
    assert.equal(service.store.ftsSearch(marker,1)[0]?.id, first.id);
    assert.match(await post("search",query), /WindsongBeacon/);
    runStudio(owner, { action:"pause", id:session_id, version:0, paused:true });
    owner.upsert({ id:"late", session_id, content:marker + " incoming from another agent." });
    assert.ok(service.indexed.nodes.has(guard.id));
    assert.ok(!service.indexed.nodes.has(first.id));
    assert.deepEqual(service.store.ftsSearch(marker), []);
    assert.equal(service.store.ftsSearch("identifiers")[0]?.id,guard.id);
    const prompt = await post("context", { ...query, session_id });
    assert.match(prompt, /Never share identifiers/);
    assert.doesNotMatch(prompt, /WindsongBeacon/);
    for (const mode of ["auto","blended","routed","lexical","graph","semantic"]) {
      const hits = await search({ ...query, mode }, env);
      const compiled = await context({ ...query, mode, max_tokens:20 }, env);
      assert.doesNotMatch(JSON.stringify([hits,compiled]), /WindsongBeacon/, mode);
    }
    const histories = await Promise.all([
      post("search",query),post("history",{id:first.id}),post("manage",{op:"related",id:publicFact.id}),
      history({},env), history({id:first.id,follow_replacements:true},env),
      manage({op:"rollback_preview",commit_id:first.created_commit},env),
    ]);
    assert.doesNotMatch(JSON.stringify(histories), /WindsongBeacon/);
    assert.doesNotMatch(JSON.stringify(service.asOf({validTime:env.now})), /WindsongBeacon/);
    assert.match(JSON.stringify(runStudio(owner, { action:"read", id:session_id })), /WindsongBeacon/);
    runStudio(owner, { action:"pause", id:session_id, version:1, paused:false });
    assert.match(await post("search",query), /WindsongBeacon/);
    assert.equal(service.store.ftsSearch(marker).length, 2);
    assert.ok(service.indexed.nodes.has("late"));
  });
}
