import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { MemoryService } from "../src/storage/service.js";
import { startRestServer } from "../src/mcp/rest.js";
import { startHttpTransport } from "../src/mcp/http.js";
import { isLoopbackHost } from "../src/mcp/request-origin.js";

/** HTTP clients must be able to exercise raw Host. Fetch can rewrite it. */
function post(port: number, path: string, body: unknown, headers: Record<string, string>) {
  return new Promise<{status: number; data: string}>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({
      hostname: "127.0.0.1", port, path, method: "POST",
      headers: {"content-type": "text/plain", "content-length": Buffer.byteLength(payload), ...headers},
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(Buffer.from(chunk)));
      res.once("end", () => resolve({status: res.statusCode!, data: Buffer.concat(chunks).toString()}));
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end(payload);
  });
}

test("loopback recognition is restricted to actual local names or IP literals", () => {
  for (const host of ["localhost", "LOCALHOST", "::1", "127.0.0.1", "127.5.0.4"]) assert.equal(isLoopbackHost(host), true);
  for (const host of ["127.example.invalid", "127.0.0.1.evil.test", "0.0.0.0", "192.168.1.2", "::"]) assert.equal(isLoopbackHost(host), false);
});

test("REST rejects foreign browser origins and rebound Hosts before executing a write", async () => {
  const service = new MemoryService({dbPath: ":memory:"});
  const server = await startRestServer({port: 0, context: {service, now: Date.now()}});
  try {
    const body = {content: "test synthetic browser memory"};
    for (const headers of [
      {origin: "https://unrelated.invalid"},
      {origin: "null"},
      {host: "rebound.invalid", origin: "http://rebound.invalid"},
      {host: "rebound.invalid"},
      {origin: `http://127.0.0.1:${server.port+1}`},
    ]) {
      const result = await post(server.port, "/v1/write", body, headers as Record<string,string>);
      assert.equal(result.status, 403, JSON.stringify(headers));
    }
    assert.equal(service.stats().nodes, 0, "refused requests must not mutate memory");
    assert.equal(service.stats().commits, 0);
    const native = await post(server.port, "/v1/write", body, {"content-type": "application/json"});
    assert.equal(native.status, 200, native.data);
    const same = await post(server.port, "/v1/write", {content:"same origin memory"},
      {"content-type": "application/json", origin: `http://127.0.0.1:${server.port}`});
    assert.equal(same.status, 200, same.data);
    assert.equal(service.stats().nodes, 2);
  } finally {
    await server.close();
    service.close();
  }
});

test("legacy MCP rejects foreign Origin and rebound Host before allocating a session", async () => {
  const server = await startHttpTransport(() => new Server({name:"origin-test",version:"1.0.0"}), {port:0});
  try {
    const body = {jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}}};
    const headers = {"content-type":"application/json", accept:"application/json, text/event-stream"};
    for (const extra of [
      {origin:"https://unrelated.invalid"}, {origin:"null"},
      {host:"rebound.invalid",origin:"http://rebound.invalid"}, {host:"rebound.invalid"},
    ]) {
      assert.equal((await post(server.port, server.path, body, {...headers,...extra} as Record<string,string>)).status,403);
    }
    assert.equal(server.sessionCount,0);
    assert.equal((await post(server.port,server.path,body,headers)).status,200);
    assert.equal(server.sessionCount,1);
  } finally { await server.close(); }
});

test("bounded legacy sessions refuse new initialization, expire only idle sessions, and free capacity on close", async () => {
  const server=await startHttpTransport(()=>new Server({name:"capacity-test",version:"1.0.0"}),{
    port:0,maxSessions:1,idleSessionMs:800,
  });
  const endpoint=`http://127.0.0.1:${server.port}${server.path}`;
  const headers={"content-type":"application/json",accept:"application/json, text/event-stream"};
  const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}}});
  const initialize=()=>fetch(endpoint,{method:"POST",headers,body});
  try{
    const first=await initialize();assert.equal(first.status,200);await first.text();
    const session=first.headers.get("mcp-session-id");assert.ok(session);
    const denied=await initialize();assert.equal(denied.status,503);await denied.text();
    assert.equal(server.sessionCount,1);
    await new Promise(resolve=>setTimeout(resolve,850));
    const expired=await fetch(endpoint,{method:"POST",headers:{...headers,"mcp-session-id":session},body:JSON.stringify({jsonrpc:"2.0",id:2,method:"ping"})});
    assert.equal(expired.status,404);await expired.text();
    assert.equal(server.sessionCount,0);
    // Invalid requests don't consume slots.
    const bad=await fetch(endpoint,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:3,method:"ping"})});
    assert.notEqual(bad.status,200);await bad.text();
    assert.equal(server.sessionCount,0);
    const next=await initialize();assert.equal(next.status,200);await next.text();
    const nextSession=next.headers.get("mcp-session-id");assert.ok(nextSession);
    const close=await fetch(endpoint,{method:"DELETE",headers:{...headers,"mcp-session-id":nextSession}});
    assert.equal(close.status,200);await close.text();
    assert.equal(server.sessionCount,0);
  }finally{await server.close();}
});

test("idle expiration does not reclaim an open client SSE stream", {timeout:8000},async()=>{
  const server=await startHttpTransport(()=>new Server({name:"sse-test",version:"1.0.0"}),{port:0,maxSessions:1,idleSessionMs:1000});
  const endpoint=`http://127.0.0.1:${server.port}${server.path}`;
  const headers={"content-type":"application/json",accept:"application/json, text/event-stream"};
  const first=await fetch(endpoint,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"fixture",version:"1"}}})});
  assert.equal(first.status,200);await first.text();
  const session=first.headers.get("mcp-session-id");assert.ok(session);
  const abort=new AbortController();
  const stream=fetch(endpoint,{headers:{accept:"text/event-stream","mcp-session-id":session},signal:abort.signal});
  // The server may delay flushing SSE headers until an actual event. Keep
  // the connection open while another request forces the idle sweep.
  const settled=stream.catch(()=>undefined);
  try{
    await new Promise(resolve=>setTimeout(resolve,1100));
    const ping=await fetch(endpoint,{method:"POST",headers:{...headers,"mcp-session-id":session},body:JSON.stringify({jsonrpc:"2.0",id:2,method:"ping"})});
    assert.equal(ping.status,200);await ping.text();
    assert.equal(server.sessionCount,1);
  }finally{
    abort.abort();const result=await settled;await result?.body?.cancel().catch(()=>undefined);await server.close();
  }
});
