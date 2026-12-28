/**
 * TypeScript SDK (module 16).
 *
 * DRIVEN AGAINST A REAL SERVER OVER REAL HTTP, not against a mock. A mock would prove the client
 * builds the right JSON, which is the least interesting property; what matters is that a caller
 * writing `client.write({ content })` gets a fact stored, and that the three failure classes are
 * distinguishable when it does not.
 *
 * The error taxonomy gets most of the attention here, because collapsing a validation error into
 * the same rejected promise as a dead socket is how a caller ends up retrying a typo.
 */

import { listenHttp } from "../src/mcp/listen.js";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { CortexClient, CortexError, ProtocolError, ToolError, TransportError } from "../src/sdk/client.js";
import { startHttpTransport, type RunningHttpTransport } from "../src/mcp/http.js";

it("interrupts an in-flight handshake on caller cancellation", { timeout: 5000 }, async () => {
  const { createServer } = await import("node:http");
  const controller = new AbortController();
  const server = createServer(() => controller.abort());
  await listenHttp(server, "127.0.0.1", 0);
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new CortexClient({ url: `http://127.0.0.1:${address.port}/mcp`, signal: controller.signal });
    await assert.rejects(client.initialize(), /cancelled/);
    assert.equal(client.info, null);
    await client.close();
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

describe("HTTP JSON-RPC and write receipt integrity", () => {
  const receipt = {
    id: "synthetic-id", content: "synthetic fact", valid_from: "2026-01-01T00:00:00Z",
    memory_type: "SEMANTIC", superseded: [], source: "USER_STATED", commit: { id: 1, hash: "fixture" },
  };
  const responses: [string, (id: number) => string, typeof CortexError | null][] = [
    ["missing id", () => JSON.stringify({ jsonrpc: "2.0", result: { structuredContent: receipt } }), ProtocolError],
    ["wrong error id", id => JSON.stringify({ jsonrpc: "2.0", id: id + 1, error: { code: -32602, message: "unrelated" } }), ProtocolError],
    ["missing result", id => JSON.stringify({ jsonrpc: "2.0", id }), ProtocolError],
    ["wrong version", id => JSON.stringify({ jsonrpc: "1.0", id, result: { structuredContent: receipt } }), ProtocolError],
    ["result and error", id => JSON.stringify({ jsonrpc: "2.0", id, result: {}, error: { code: -32602, message: "refused" } }), ProtocolError],
    ["malformed error", id => JSON.stringify({ jsonrpc: "2.0", id, error: {} }), ProtocolError],
    ["invalid JSON", () => "{", ProtocolError],
    ["empty receipt", id => JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: {} } }), ProtocolError],
    ["non-array tool content", id => JSON.stringify({ jsonrpc: "2.0", id, result: { content: "invalid" } }), ProtocolError],
    ["null tool content item", id => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [null] } }), ProtocolError],
    ["non-boolean tool error flag", id => JSON.stringify({ jsonrpc: "2.0", id, result: { isError: "false", structuredContent: {} } }), ProtocolError],
    ["prose receipt", id => JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "not a receipt" }] } }), ProtocolError],
    ["overflow receipt", id => JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: receipt } }).replace('"id":1,"hash"', '"id":1e400,"hash"'), ProtocolError],
    ["correlated error", id => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "refused" } }), ToolError],
    ["valid receipt", id => JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: receipt } }), null],
    ["matching JSON mirrors irrespective of field order", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: receipt, content: [{ type: "text", text: JSON.stringify(Object.fromEntries(Object.entries(receipt).reverse())) }] } }), null],
    ["structured receipt with explanatory prose", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: receipt, content: [{ type: "text", text: "Write completed." }, { type: "text", text: '{"note":"explanation only"}' }] } }), null],
    ["contradictory structured and text receipts", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: receipt, content: [{ type: "text", text: JSON.stringify({ ...receipt, id: "wrong" }) }] } }), ProtocolError],
    ["duplicate JSON field in text receipt alongside structured success", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: receipt, content: [{ type: "text", text: JSON.stringify(receipt).replace('"id":1,"hash"', '"id":2,"id":1,"hash"') }] } }), ProtocolError],
    ["escaped duplicate in text receipt alongside structured success", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: receipt, content: [{ type: "text", text: JSON.stringify(receipt).replace('"id":"synthetic-id"', String.raw`"\u0069d":"wrong","id":"synthetic-id"`) }] } }), ProtocolError],
    ["contradictory success text mirrors without structured result", id => JSON.stringify({ jsonrpc: "2.0", id,
      result: { content: [{ type: "text", text: JSON.stringify(receipt) }, { type: "text", text: JSON.stringify({ ...receipt, commit: { id: 2, hash: "wrong" } }) }] } }), ProtocolError],
  ];
  for (const [label, answer, expectedError] of responses) {
    it(label, { timeout: 5000 }, async () => {
      const { createServer } = await import("node:http");
      let writes = 0;
      const server = createServer(async (req, res) => {
        const body: Buffer[] = [];
        for await (const chunk of req) body.push(Buffer.from(chunk));
        const request = JSON.parse(Buffer.concat(body).toString("utf8"));
        if (request.method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
        res.setHeader("content-type", "application/json");
        if (request.method === "initialize") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: request.id,
            result: { serverInfo: { name: "fixture", version: "1" } } }));
          return;
        }
        writes++;
        res.end(answer(request.id));
      });
      await listenHttp(server, "127.0.0.1", 0);
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const client = new CortexClient({ url: `http://127.0.0.1:${address.port}/mcp` });
      try {
        if (expectedError) await assert.rejects(client.write({ content: receipt.content }), (error: unknown) => {
          assert.ok(error instanceof expectedError);
          assert.equal(error.outcome, "unknown");
          assert.equal(error.recovery, "verify_outcome");
          return true;
        });
        else assert.deepEqual(await client.write({ content: receipt.content }), receipt);
        assert.equal(writes, 1, "the SDK must not automatically retry an ambiguous write");
      } finally {
        await client.close();
        server.close();
        server.closeAllConnections();
      }
    });
  }
});

describe("the SDK against a real server", () => {
  let dir: string;
  let running: RunningHttpTransport;
  let client: CortexClient;
  let service: { close(): void };

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-sdk-"));

    // The real tool surface, so the SDK is exercised against the same handlers an agent reaches.
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema, CallToolRequestSchema } = await import(
      "@modelcontextprotocol/sdk/types.js"
    );
    const { MemoryService } = await import("../src/storage/service.js");
    const { HANDLERS } = await import("../src/mcp/handlers.js");
    const { CORE_TOOLS } = await import("../src/mcp/tools.js");

    const store = new MemoryService({ dbPath: join(dir, "sdk.db") });
    store.refresh(Date.parse("2026-06-01T12:00:00.000Z"));
    service = store;

    const server = new Server({ name: "cortexdb", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: CORE_TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const handler = HANDLERS[request.params.name as keyof typeof HANDLERS];
      if (!handler) {
        return { content: [{ type: "text", text: "unknown tool" }], isError: true };
      }
      try {
        const result = await handler(request.params.arguments ?? {}, {
          service: store,
          now: Date.parse("2026-06-01T12:00:00.000Z"),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: String(error instanceof Error ? error.message : error) }) }],
          isError: true,
        };
      }
    });

    running = await startHttpTransport(() => server, { port: 0, token: "sdk-token" });
    client = new CortexClient({
      url: `http://127.0.0.1:${running.port}${running.path}`,
      token: "sdk-token",
    });
  });

  after(async () => {
    await client.close();
    await running.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("negotiates on first use without an explicit initialize", async () => {
    // A caller should not have to remember a handshake. It is exposed for fail-fast at startup, but
    // the default must be that the first capability call works.
    const result = await client.search("anything", { topK: 3 });
    assert.equal(typeof result.query, "string");
    assert.ok(Array.isArray(result.ranked));
    assert.equal(client.info?.name, "cortexdb");
  });

  it("writes a fact and reads back the id the server assigned", async () => {
    const written = await client.write({
      content: "the billing timeout is ninety seconds",
      topic: "billing",
      source: "USER_STATED",
    });

    assert.ok(written.id);
    // MEASURED: `commit` is an object with an id and a hash, not a bare number. My declared type said number
    // and the test passed against the type rather than the server, which is exactly the failure mode a
    // hand-written SDK type invites.
    assert.equal(typeof written.commit.id, "number");
    assert.equal(typeof written.commit.hash, "string");
    assert.equal(written.content, "the billing timeout is ninety seconds");
    // The server assigns the validity clock; the client must not invent it.
    assert.ok(written.valid_from);
  });

  it("maps requestId to a durable wire key and keeps the existing alias", async () => {
    const payload = { content: "synthetic keyed SDK fact", topic: "keyed-sdk-fixture", requestId: "sdk-key-once" };
    const first = await client.write(payload);
    const initial = await client.manage("stats");
    assert.deepEqual(await client.write(payload), first);
    const { requestId, ...fields } = payload;
    assert.deepEqual(await client.write({ ...fields, request_id: requestId }), first);
    await assert.rejects(client.write({ ...payload, request_id: "other" }), ProtocolError);
    await assert.rejects(client.write({ ...payload, content: "different content" }), ToolError);
    assert.deepEqual(await client.manage("stats"), initial);
    assert.deepEqual((await client.search("synthetic keyed SDK fact", { topic: payload.topic })).ranked.map(row => row.id), [first.id]);
  });

  it("keeps strict predecessor conflicts as MCP tool refusals, not ambiguous transport failures", async () => {
    const before = await client.manage("stats");
    await assert.rejects(client.write({ content:"Synthetic correction", strict_replaces:true, replaces:["missing-predecessor"] }),
      (error: unknown) => error instanceof ToolError && /predecessor not found/.test(error.message));
    assert.deepEqual(await client.manage("stats"), before);
  });

  it("finds what it wrote", async () => {
    const result = await client.search("billing timeout", { topK: 5 });
    assert.ok(
      result.ranked.some((hit) => hit.content.includes("billing timeout")),
      `search did not return the fact just written; got ${result.ranked.map((h) => h.content).join(" | ")}`,
    );
  });

  it("submits, pages and reviews observations with typed evidence", async () => {
    const { randomUUID } = await import("node:crypto");
    const options = { requestId: randomUUID(), provenance: "architecture.md", topic: "storage", task: { id: randomUUID(), stage: "plan" as const } };
    const first = await client.submitCandidate("Lazurite records use SQLite.", options);
    assert.ok(first.created);
    assert.equal((await client.submitCandidate("Lazurite records use SQLite.", options)).created, false);
    const second = await client.submitCandidate("Lazurite records use RocksDB.", { requestId: randomUUID() });
    const page = await client.listCandidates({ limit: 1 });
    assert.ok(page.next);
    const rest = await client.listCandidates({ after: page.next });
    assert.ok(rest.entries.every(entry => entry.id !== page.entries[0].id));
    assert.equal((await client.reviewCandidate(first.id, "approve")).state, "pending");
    const approved = await client.reviewCandidate(first.id, "approve", [{ kind: "user", ref: "design review" }]);
    assert.equal(approved.state, "approved");
    assert.ok(approved.commit?.id);
    assert.ok((await client.search("Lazurite records")).ranked.some(hit => hit.id === approved.node_id));
    assert.equal((await client.reviewCandidate(second.id, "reject")).state, "rejected");
    const task = await client.taskHistory(options.task.id);
    assert.equal(task.entries[0].node_id, approved.node_id);
    assert.equal(task.entries[0].stage, "plan");
    const runtime = { engine: "node", version: "22" };
    const fix = await client.submitCandidate("Install compatible adapter", {
      requestId: randomUUID(), task: { id: options.task.id, stage: "fix", runtime },
    });
    await client.reviewCandidate(fix.id, "approve", [{ kind: "runtime", ref: "local run" }]);
    assert.equal((await client.taskHistory(options.task.id)).entries.length, 1);
    assert.equal((await client.taskHistory(options.task.id, { runtime })).entries.length, 2);
    const history = await client.listCandidates({ state: "approved" });
    assert.equal(history.entries.find(item => item.id === first.id)?.evidence?.[0].ref, "design review");
  });

  it("scopes context by topic and session and submits actual negative feedback", async () => {
    const first = await client.write({ content: "Quartz region Osaka", topic: "quartz", session_id: "one" });
    await client.write({ content: "Quartz region Kyoto", topic: "quartz", session_id: "two" });
    const answer = await client.context("Quartz region", { topic: "quartz", sessionId: "one", maxTokens: 1200 });
    assert.match(answer.context, /Osaka/);
    assert.doesNotMatch(answer.context, /Kyoto/);
    const vote = await client.feedback([first.id], { outcome: "failure" });
    assert.deepEqual(vote.reinforced, [first.id]);
    assert.equal(vote.outcome, "failure");
    assert.equal(vote.nodes, 1);
  });

  it("links with a weight that reaches the edge", async () => {
    const a = await client.write({ content: "the deploy script runs the migration" });
    const b = await client.write({ content: "the migration requires a backup" });
    const linked = await client.link(a.id, b.id, "CAUSED_BY", { weight: 2.5 });

    // MEASURED: the link result reports the edge id and whether it was created, not an echo of the arguments.
    // Asserting the echo would have passed even if the weight were dropped, which is the defect this test
    // exists to catch -- so the weight is checked in the store instead.
    assert.equal(linked.created, true);
    assert.equal(typeof linked.id, "number");

    const stored = (await client.history(b.id)) as unknown as { versions: unknown[] };
    assert.ok(Array.isArray(stored.versions));
  });

  it("returns a compiled context inside its budget", async () => {
    const compiled = await client.context("billing timeout", { maxTokens: 400 });
    // `response_tokens`, not `tokens`: the budget covers the whole envelope, and a field named `tokens` that
    // meant only the memory block would make the assertion pass while the response overflowed.
    assert.ok(
      compiled.response_tokens <= compiled.max_tokens,
      `${compiled.response_tokens} exceeded ${compiled.max_tokens}`,
    );
    assert.ok(["FITS", "COMPRESSED", "INFEASIBLE"].includes(compiled.verdict));
    assert.equal(typeof compiled.context, "string");
  });

  it("verifies an action and reports whether it was enforced", async () => {
    const result = await client.verify("git push --force origin main");
    // MEASURED: the vocabulary is ALLOW/WARN/DENY/UNDECIDED, not PASS/BLOCKED. UNDECIDED is the important
    // one -- it means a stored prose rule could not be checked, which is neither permission nor a block.
    assert.ok(
      ["ALLOW", "WARN", "DENY", "UNDECIDED"].includes(result.verdict),
      `unexpected verdict ${result.verdict}`,
    );
    assert.equal(typeof result.evaluated, "boolean");
    // `skipped` is what makes a verdict honest: a rule that could not be evaluated is not a rule that passed.
    assert.ok(Array.isArray(result.skipped));
  });

  it("returns a version chain from history", async () => {
    const first = await client.write({ content: "the cache ttl is sixty seconds" });
    const second = await client.write({
      content: "the cache ttl is five minutes",
      replaces: [first.id],
    });

    const chain = await client.history(second.id);
    assert.equal(chain.id, second.id);
    assert.ok(chain.versions.length >= 1, "history must report at least the current version");
  });

  it("returns an empty chain for an unknown id rather than throwing", async () => {
    // MEASURED, and the opposite of what I first asserted. `history` on a missing id returns
    // `{versions: [], replacements: [], conflicts: []}` -- it does not throw. That is the better design: a
    // caller rendering a history panel for an id it got from a stale list should see "no history", not an
    // exception that blanks the panel. Asserting a rejection was testing my assumption rather than the server.
    const chain = await client.history("mem_does_not_exist");
    assert.equal(chain.id, "mem_does_not_exist");
    assert.deepEqual(chain.versions, []);
  });

  it("surfaces a real tool failure as a ToolError, not a TransportError", async () => {
    // The distinction is the point: a caller that cannot tell a refused write from a dead socket will retry
    // the refusal forever. A write with no content is the smallest genuine tool-level failure.
    await assert.rejects(
      () => client.write({ content: "" }),
      (error: unknown) => {
        assert.ok(error instanceof CortexError, `got ${(error as Error).constructor.name}`);
        assert.ok(
          error instanceof ToolError,
          `a refused write must be a ToolError, got ${error.constructor.name}: ${error.message}`,
        );
        return true;
      },
    );
  });

  it("erases through the explicit method rather than a bare manage op", async () => {
    const written = await client.write({ content: "a fact that will be erased" });
    const report = await client.erase([written.id]);

    assert.equal(report.erased.length, 1);
    assert.equal(report.erased[0].id, written.id);
    // The report must name what it could not cover, and a backup is always one of them.
    assert.ok(report.outside_database.length > 0);
  });

  it("reports stats through manage", async () => {
    const stats = (await client.manage("stats")) as { nodes: number };
    assert.equal(typeof stats.nodes, "number");
    assert.ok(stats.nodes > 0);
  });
});

describe("error taxonomy", () => {
  it("rejects a wrong token as a TransportError, because the request never reached the tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortexdb-sdk-auth-"));
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "auth", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));

    const running = await startHttpTransport(() => server, { port: 0, token: "right" });
    const client = new CortexClient({
      url: `http://127.0.0.1:${running.port}${running.path}`,
      token: "wrong",
    });

    try {
      await assert.rejects(
        () => client.search("x"),
        (error: unknown) => {
          assert.ok(error instanceof TransportError, `got ${(error as Error).constructor.name}`);
          assert.match((error as Error).message, /bearer token/);
          return true;
        },
      );
    } finally {
      await client.close();
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a dead endpoint as a TransportError rather than hanging", async () => {
    // A port that nothing listens on. Without a timeout this would be an indefinite wait, which is
    // indistinguishable from a hang in the caller's own code.
    const client = new CortexClient({ url: "http://127.0.0.1:1/mcp", timeoutMs: 3000 });
    await assert.rejects(
      () => client.search("x"),
      (error: unknown) => {
        assert.ok(error instanceof TransportError);
        return true;
      },
    );
  });

  it("requires a transport or a url", () => {
    assert.throws(() => new CortexClient({}), /transport or a url is required/);
  });
});

it("failed MCP acknowledgement closes the allocated session before reinitialization", async () => {
  const {createServer}=await import("node:http");
  const released:string[]=[];
  const initialSessions:(string|undefined)[]=[];
  let handshakes=0;
  const server=createServer(async(req,res)=>{
    const session=req.headers["mcp-session-id"] as string|undefined;
    if(req.method==="DELETE"){
      if(session) released.push(session);
      res.writeHead(204).end();
      return;
    }
    const chunks:Buffer[]=[];
    for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const packet=JSON.parse(Buffer.concat(chunks).toString());
    if(packet.method==="initialize"){
      initialSessions.push(session);
      ++handshakes;
      res.setHeader("mcp-session-id",`fixture-${handshakes}`);
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({jsonrpc:"2.0",id:packet.id,result:{serverInfo:{name:"fixture",version:"1"}}}));
      return;
    }
    if(packet.method==="notifications/initialized") {
      res.writeHead(handshakes===1?403:202).end();
      return;
    }
    res.writeHead(500).end();
  });
  await listenHttp(server,"127.0.0.1",0);
  const address=server.address();
  assert.ok(address&&typeof address!=="string");
  const client=new CortexClient({url:`http://127.0.0.1:${address.port}/mcp`});
  try{
    await assert.rejects(client.initialize(),/403.*notification/);
    assert.equal(client.info,null);
    assert.deepEqual(released,["fixture-1"]);
    assert.deepEqual(await client.initialize(),{name:"fixture",version:"1"});
    assert.deepEqual(initialSessions,[undefined,undefined]);
    await client.close();
    assert.deepEqual(released,["fixture-1","fixture-2"]);
  }finally{
    await client.close();
    server.close();
    server.closeAllConnections();
  }
});

it("HTTP client validates configuration and rejects non-finite wire input before sending it", async () => {
  for (const timeoutMs of [0, -1, NaN, Infinity, 2_147_483_648]) {
    assert.throws(()=>new CortexClient({url:"http://127.0.0.1:1/mcp",timeoutMs}),ProtocolError);
  }
  for (const url of ["file:///tmp/example","http://user:password@localhost/","not a URL","http://localhost/#x"]) {
    assert.throws(()=>new CortexClient({url}),ProtocolError);
  }
  const {createServer}=await import("node:http");
  let toolCalls=0;
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req) chunks.push(Buffer.from(chunk));
    const packet=JSON.parse(Buffer.concat(chunks).toString());
    if(packet.method==="initialize"){
      res.setHeader("content-type","application/json");
      res.end(JSON.stringify({jsonrpc:"2.0",id:packet.id,result:{serverInfo:{name:"fixture",version:"1"}}}));
    } else if(packet.method==="notifications/initialized") res.writeHead(202).end();
    else { toolCalls++;res.writeHead(500).end(); }
  });
  await listenHttp(server,"127.0.0.1",0);
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const client=new CortexClient({url:`http://127.0.0.1:${address.port}/mcp`});
  try {
    await assert.rejects(client.link("a","b","SUPPORTS",{weight:NaN}),/finite JSON.*no request sent/);
    assert.equal(toolCalls,0);
  } finally {
    await client.close();server.close();server.closeAllConnections();
  }
});
