import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryService } from "../src/storage/service.js";
import { startRestServer, type RunningRestServer } from "../src/mcp/rest.js";
import { write, manage } from "../src/mcp/handlers.js";
import { rejectionInfo } from "../src/mcp/error-contract.js";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const iso = (instant: number) => new Date(instant).toISOString();

async function writeVia(rest: RunningRestServer, payload: object, route = "/v1/write") {
  const response = await fetch(`http://127.0.0.1:${rest.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: await response.json() };
}

test("strict correction conflict is 409 across independent REST servers, not an ambiguous 500", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rest-strict-conflict-"));
  const db = join(dir, "memory.db");
  const a = new MemoryService({ dbPath: db });
  const b = new MemoryService({ dbPath: db });
  const servers: RunningRestServer[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    b.close(); a.close(); rmSync(dir, { recursive: true, force: true });
  });
  a.pinClock(NOW - 5_000);
  a.upsert({ id: "predecessor", content: "Original synthetic fact" });
  a.pinClock(NOW); b.pinClock(NOW);
  assert.equal(b.store.getNode("predecessor")?.invalidated_at, null);
  const firstServer = await startRestServer({ port: 0, context: { service: a, now: NOW } });
  servers.push(firstServer);
  const secondServer = await startRestServer({ port: 0, context: { service: b, now: NOW } });
  servers.push(secondServer);
  const first = { content: "First synthetic correction", request_id: "first", replaces: ["predecessor"], strict_replaces: true };
  const second = { content: "Second synthetic correction", request_id: "second", replaces: ["predecessor"], strict_replaces: true };
  const winner = await writeVia(firstServer, first);
  assert.equal(winner.status, 200);
  const before = a.stats();
  const loser = await writeVia(secondServer, second);
  assert.equal(loser.status, 409, JSON.stringify(loser));
  assert.deepEqual(loser.body, { error: "strict_replaces predecessor: predecessor already invalidated", error_info: rejectionInfo("strict_replacement_conflict") });
  assert.deepEqual(b.stats(), before);
  assert.deepEqual(await writeVia(secondServer, first), winner);
  assert.deepEqual(a.stats(), before);

  // The shared MCP handler retains the exact refusal and no commit is created.
  await assert.rejects(write(second, { service: b, now: NOW }), /predecessor already invalidated/);
  assert.deepEqual(b.stats(), before);
});

test("strict preconditions remain precise; malformed input remains 400 and corrupt receipt remains 500", async t => {
  const service = new MemoryService({ dbPath: ":memory:" });
  let rest: RunningRestServer | undefined;
  t.after(async () => { await rest?.close(); service.close(); });
  service.pinClock(NOW - 5_000);
  service.upsert({ id:"bounded", content:"Bounded fact", valid_to:iso(NOW + 60_000) });
  service.upsert({ id:"future", content:"Future fact", valid_from:iso(NOW + 60_000) });
  service.upsert({ id:"archived", content:"Archived fact" });
  service.upsert({ id:"valid", content:"Valid fact" });
  service.store.setArchived("archived", iso(NOW - 1_000));
  service.pinClock(NOW);
  rest = await startRestServer({ port: 0, context: { service, now: NOW } });
  const before = service.stats();
  for (const [target, reason] of [["missing","not found"],["bounded","validity already bounded"],["future","not current"],["archived","archived"]]) {
    const result = await writeVia(rest, { content:"Synthetic correction", replaces:[target], strict_replaces:true });
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.deepEqual(result.body, { error: `strict_replaces ${target}: predecessor ${reason}`, error_info: rejectionInfo("strict_replacement_conflict") });
  }
  const malformed = await writeVia(rest, { content:"Synthetic correction", replaces:["valid"], strict_replaces:"true" });
  assert.equal(malformed.status, 400);
  assert.match(malformed.body.error, /boolean/);
  assert.equal(malformed.body.error_info, undefined, "legacy validation text is not a known rejection receipt");
  assert.deepEqual(service.stats(), before);

  const request = { content:"Synthetic receipt fixture", request_id:"receipt-check" };
  assert.equal((await writeVia(rest, request)).status, 200);
  const stored = service.stats();
  for (const request_id of ["contains space", 42]) {
    const invalid = await writeVia(rest, { content:"Synthetic key", request_id });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body.error_info, rejectionInfo("invalid_write_request_id"));
  }
  const mismatch = await writeVia(rest, {...request, content:"Other synthetic receipt"});
  assert.deepEqual(mismatch, {status:400, body:{error:"request_id already used with different input", error_info:rejectionInfo("write_request_key_conflict")}});
  assert.deepEqual(service.stats(), stored);
  service.store.db.prepare("UPDATE memory_write_requests SET result_json=? WHERE request_id=?").run("{}",request.request_id);
  const corrupt = await writeVia(rest, request);
  assert.deepEqual(corrupt, { status:500, body:{error:"internal error"} });
  assert.deepEqual(service.stats(), stored);
});

test("opposite candidate review decisions return 409; same decision is safe to replay", async t => {
  const dir = mkdtempSync(join(tmpdir(), "rest-review-conflict-"));
  const db = join(dir, "memory.db");
  const a = new MemoryService({ dbPath: db });
  const b = new MemoryService({ dbPath: db });
  const servers: RunningRestServer[] = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    b.close(); a.close(); rmSync(dir, { recursive: true, force: true });
  });
  a.pinClock(NOW); b.pinClock(NOW);
  const first = await startRestServer({ port: 0, context: { service: a, now: NOW } });
  servers.push(first);
  const second = await startRestServer({ port: 0, context: { service: b, now: NOW } });
  servers.push(second);
  const review = (server: RunningRestServer, id: string, decision: string) =>
    writeVia(server, { op:"candidate_review", id, decision }, "/v1/manage");
  const submit = async () => {
    const result = await writeVia(first, { op:"candidate_submit", request_id:randomUUID(),
      content:"Synthetic candidate fixture " + randomUUID(), evidence:[{kind:"user",ref:"Synthetic confirmation"}] }, "/v1/manage");
    assert.equal(result.status, 200);
    return result.body.result.id as string;
  };
  for (const [winner, loser] of [["approve","reject"],["reject","approve"]]) {
    const id = await submit();
    const decided = await review(first, id, winner);
    assert.equal(decided.status, 200);
    assert.equal(decided.body.result.state, winner === "approve" ? "approved" : "rejected");
    const before = a.stats();
    assert.deepEqual(await review(second, id, loser), { status:409, body:{error:"Candidate already has a different decision.", error_info:rejectionInfo("candidate_decision_conflict")} });
    assert.equal((await review(second, id, winner)).body.result.state, decided.body.result.state);
    await assert.rejects(manage({op:"candidate_review",id,decision:loser},{service:b,now:NOW}), /different decision/);
    assert.deepEqual(b.stats(), before);
  }

  // An impossible persisted candidate state is corruption, not a user conflict
  // or a successful rejection. It must stay opaque to an HTTP caller.
  const damaged = await submit();
  a.store.db.prepare("UPDATE candidate_review SET state=? WHERE id=?").run("damaged",damaged);
  const before = a.stats();
  assert.deepEqual(await review(second, damaged, "reject"), {status:500,body:{error:"internal error"}});
  assert.deepEqual(b.stats(), before);
});


test("real REST queue admission refuses before mutation and distinguishes timeout", async t => {
  const service = new MemoryService({ dbPath: ":memory:" });
  let rest: RunningRestServer | undefined;
  let unblock!: ()=>void;
  const blocker = new Promise<void>(resolve => { unblock=resolve; });
  let enter!: ()=>void;
  const entered = new Promise<void>(resolve => { enter=resolve; });
  const original = service.querySnapshotAsync.bind(service);
  service.querySnapshotAsync = async (...args) => {
    enter(); await blocker;
    return original(...args);
  };
  t.after(async()=>{unblock();await rest?.close();service.close();});
  const before = service.stats();
  rest = await startRestServer({port:0,context:{service,now:NOW},workQueue:{concurrent:1,pending:0}});
  const busy = writeVia(rest,{query:"Synthetic search",mode:"blended"},"/v1/search");
  await entered;
  const refused = await fetch(`http://127.0.0.1:${rest.port}/v1/write`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({content:"Must not commit",request_id:"queued"}),
  });
  assert.equal(refused.status,503);
  assert.equal(refused.headers.get("retry-after"),"1");
  assert.deepEqual(await refused.json(),{error:"CortexDB request queue is full",error_info:rejectionInfo("request_queue_full")});
  assert.deepEqual(service.stats(),before);
  unblock();
  assert.equal((await busy).status,200);
  assert.deepEqual(service.stats(),before);
});


test("non-Error server failure is still an opaque 500 with unknown outcome", async t => {
  const service = new MemoryService({dbPath:":memory:"});
  service.querySnapshotAsync=async()=>{throw null;};
  const rest=await startRestServer({port:0,context:{service,now:NOW}});
  t.after(async()=>{await rest.close();service.close();});
  assert.deepEqual(await writeVia(rest,{query:"Synthetic failure",mode:"blended"},"/v1/search"),
    {status:500,body:{error:"internal error"}});
});
