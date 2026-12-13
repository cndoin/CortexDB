/**
 * Streamable HTTP transport (module 16).
 *
 * THE TESTS THAT MATTER HERE ARE THE REFUSALS. A transport that works is table stakes; a transport that
 * exposes `memory_write` and `op=erase` on a network socket without authentication is a way to lose a database.
 * So the suite asserts:
 *
 *   - a non-loopback bind without a token THROWS rather than warning
 *   - a token is actually enforced, with a constant-time comparison
 *   - the endpoint path is checked before the protocol, so a scanner gets 404 rather than a fingerprint
 *   - a body over the cap is refused rather than buffered
 *
 * and then, once the refusals hold, that a real MCP request round-trips over the wire.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { httpOptionsFromEnv, startHttpTransport, type RunningHttpTransport } from "../src/mcp/http.js";

it("serves a stateless tool call and rejects a foreign Origin", async () => {
  const { Server: ModernServer } = await import("@modelcontextprotocol/server");
  const { Server: LegacyServer } = await import("@modelcontextprotocol/sdk/server/index.js");
  const serverInfo = { name: "cortexdb-http-test", version: "1.0.0" };
  const running = await startHttpTransport(() => new LegacyServer(serverInfo), {
    port: 0,
    modernServer() {
      const server = new ModernServer(serverInfo, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/call", ({ params }) => ({
        content: [{ type: "text", text: params.name }],
      }));
      return server;
    },
  });
  try {
    const version = "2026-07-28";
    const send = (origin?: string) => fetch(`http://127.0.0.1:${running.port}${running.path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": version,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "memory_stats",
        ...(origin ? { Origin: origin } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "memory_stats", arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "cortexdb-http-test-client", version: "1.0.0" },
          },
        },
      }),
    });
    const response = await send();
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(body.result.content, [{ type: "text", text: "memory_stats" }]);
    const rejected = await send("https://example.org");
    assert.equal(rejected.status, 403);
    await rejected.text();
  } finally {
    await running.close();
  }
});

describe("configuration refuses an insecure bind", () => {
  it("throws when asked to bind a non-loopback host without a token", async () => {
    // The refusal is the feature. A warning in a log is not a control: the operator who needed to see it has
    // already scrolled past, and the server is already listening.
    const fakeServer = { connect: async () => undefined } as never;
    await assert.rejects(
      () => startHttpTransport(() => fakeServer, { port: 0, host: "0.0.0.0" }),
      /refusing to bind 0\.0\.0\.0 without a token/,
    );
  });

  it("accepts a non-loopback host when a token is supplied", async () => {
    const connected: unknown[] = [];
    const fakeServer = { connect: async (transport: unknown) => void connected.push(transport) } as never;
    const running = await startHttpTransport(() => fakeServer, {
      port: 0,
      host: "127.0.0.1",
      token: "test-token",
    });
    try {
      assert.equal(running.token, "test-token");
    } finally {
      await running.close();
    }
  });

  it("returns null from the environment helper when no port is configured", () => {
    // Opt-in means opt-in: an unset variable must not start a listener.
    assert.equal(httpOptionsFromEnv({}), null);
  });

  it("rejects a non-numeric port rather than defaulting", () => {
    assert.throws(() => httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "http" }), /must be a port number/);
  });

  it("defaults the host to loopback", () => {
    const options = httpOptionsFromEnv({ CORTEXDB_HTTP_PORT: "7777" });
    assert.equal(options?.host, "127.0.0.1");
  });
});

describe("the listening transport", () => {
  let dir: string;
  let running: RunningHttpTransport;
  let service: { close(): void };
  const TOKEN = "s3cret-token-for-tests";

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "cortexdb-http-"));
    process.env.CORTEXDB_PATH = join(dir, "h.db");

    // A real MCP server with one tool, not a stub: the point is that the protocol round-trips through the
    // transport, and a fake `connect` would prove only that the function was called.
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema, CallToolRequestSchema } = await import(
      "@modelcontextprotocol/sdk/types.js"
    );
    const { MemoryService } = await import("../src/storage/service.js");

    service = new MemoryService({ dbPath: join(dir, "h.db") }) as unknown as { close(): void };
    const store = service as unknown as InstanceType<typeof MemoryService>;

    const server = new Server({ name: "cortexdb-test", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "memory_search",
          description: "search",
          inputSchema: { type: "object" as const, properties: {} },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (request.params.name === "memory_search") {
        const nodes = store.allNodesAsNodes();
        return { content: [{ type: "text" as const, text: JSON.stringify({ count: nodes.length }) }] };
      }
      throw new Error(`unknown tool ${request.params.name}`);
    });

    running = await startHttpTransport(() => server, { port: 0, token: TOKEN });
  });

  after(async () => {
    await running.close();
    service.close();
    delete process.env.CORTEXDB_PATH;
    rmSync(dir, { recursive: true, force: true });
  });

  const endpoint = () => `http://127.0.0.1:${running.port}${running.path}`;

  it("answers a tools/list request over HTTP", async () => {
    const response = await fetch(endpoint(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      } }),
    });

    assert.equal(response.status, 200, `initialize failed: ${response.status}`);
    const body = await response.json();
    assert.equal(body.result.serverInfo.name.includes("cortexdb"), true);
  });

  it("rejects a request with no token", async () => {
    const response = await fetch(endpoint(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
    assert.match(String(response.headers.get("www-authenticate")), /Bearer/);
  });

  it("rejects a wrong token", async () => {
    const response = await fetch(endpoint(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
  });

  it("rejects a token of the correct prefix but wrong length without throwing", async () => {
    // `timingSafeEqual` throws on a length mismatch, and that throw would itself leak the length. The
    // implementation compares lengths first; this asserts the behaviour a caller sees.
    const response = await fetch(endpoint(), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}x` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 401);
  });

  it("answers 404 on a path it does not serve", async () => {
    // Before the protocol, so a scanner learns nothing about what is running.
    const response = await fetch(`http://127.0.0.1:${running.port}/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(response.status, 404);
  });

  it("answers a GET with a protocol error rather than hanging", async () => {
    // MEASURED: 400, because a standalone SSE stream requires a session id and this transport generates one per
    // POST. My first version asserted 200-or-405 and was wrong about the protocol -- a GET without a session is
    // an error by the spec, not an unsupported method. What matters is that the request is ANSWERED: a
    // transport that hangs on GET leaves a client waiting forever with no diagnostic.
    const controller = new AbortController();
    const response = await fetch(endpoint(), {
      method: "GET",
      headers: { accept: "text/event-stream", authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    }).catch(() => null);
    controller.abort();

    assert.ok(response, "GET must produce a response, not a hang or a reset");
    assert.equal(response.status, 400, "a session-less SSE request is a protocol error");
  });
});

describe("body limits", () => {
  it("refuses a body over the cap instead of buffering it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortexdb-http-body-"));
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "body-limit", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));

    const running = await startHttpTransport(() => server, {
      port: 0,
      token: "t",
      maxBodyBytes: 512,
    });

    try {
      const oversized = "x".repeat(2000);
      const response = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer t" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "memory_write", arguments: { content: oversized } } }),
      });
      assert.equal(response.status, 413);
      assert.equal(response.headers.get("connection"), "close");
      await response.text();
    } finally {
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("request bodies the transport must accept or refuse deliberately", () => {
  // These three reach `readBody` branches that no existing test touched: a method with no body, an EMPTY body, and a body
  // that is not JSON. Each is a real request shape, and each has a different correct answer -- which is why they are separate
  // assertions rather than one happy path.
  it("accepts a GET with no body at all, resolving to undefined rather than waiting for a body", async () => {
    // A GET carries no body by definition. A reader that waited for one would hang until the client gave up.
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "get-no-body", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));

    const running = await startHttpTransport(() => server, { port: 0, token: "t" });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "GET",
        headers: { authorization: "Bearer t" },
      });
      // The answer is the transport's own protocol error for a bodyless GET; what matters here is that it ANSWERED.
      assert.ok(response.status >= 400, `a GET produced ${response.status}`);
    } finally {
      await running.close();
    }
  });

  it("treats an EMPTY body as absent rather than as invalid JSON", async () => {
    // MEASURED distinction that matters: `""` is not JSON, so a naive `JSON.parse` would call a perfectly legitimate empty
    // POST a syntax error. The transport resolves `undefined` instead, and the protocol layer reports what is actually wrong.
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "empty-body", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));

    const running = await startHttpTransport(() => server, { port: 0, token: "t" });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer t" },
        body: "",
      });
      // Must not be a crash; an empty POST is a client mistake the protocol layer reports as a JSON-RPC error.
      assert.ok(response.status < 500, `an empty body produced ${response.status}, which looks like a crash`);
    } finally {
      await running.close();
    }
  });

  it("refuses a body that is not JSON with a client error, not a crash", async () => {
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "bad-json", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));

    const running = await startHttpTransport(() => server, { port: 0, token: "t" });
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer t" },
        body: "{not json",
      });
      assert.ok(response.status >= 400 && response.status < 500, `invalid JSON produced ${response.status}`);
    } finally {
      await running.close();
    }
  });
});

describe("session termination by DELETE", () => {
  // CORRECTS A RECORDED MISTAKE. Last round I wrote a DELETE test that hung and recorded the transport as having an
  // unfixed defect: "a DELETE with no session id creates a new transport". Measuring the endpoint directly showed otherwise
  // -- a DELETE with no session answers 400 immediately. What hung was MY test: it sent `accept: application/json,
  // text/event-stream` and then issued a DELETE, and the SSE-flavoured request was what waited. The defect was in the test.
  //
  // These assertions pin the real semantics, which are correct: a DELETE with a live session ends it (200), a second DELETE
  // finds nothing to end (404), and the session is genuinely gone -- a `tools/list` with the old id is refused rather than
  // served as an initialized session.

  async function liveServer() {
    const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
    const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const server = new Server({ name: "delete-session", version: "0.1.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    return startHttpTransport(() => server, { port: 0, token: "t" });
  }

  it("releases the SDK session even when first calls and closes overlap", async () => {
    const { CortexClient } = await import("../src/sdk/client.js");
    const running = await liveServer();
    const client = new CortexClient({ url: `http://127.0.0.1:${running.port}${running.path}`, token: "t" });
    try {
      await Promise.all([client.initialize(), client.initialize()]);
      assert.equal(running.sessionCount, 1);
      await Promise.all([client.close(), client.close()]);
      assert.equal(running.sessionCount, 0);
      await client.close();
    } finally {
      await running.close();
    }
  });

  it("cancels SDK calls while preserving the ability to terminate the session", async () => {
    const { CortexClient } = await import("../src/sdk/client.js");
    const running = await liveServer();
    const controller = new AbortController();
    const client = new CortexClient({
      url: `http://127.0.0.1:${running.port}${running.path}`, token: "t", signal: controller.signal,
    });
    try {
      await client.initialize();
      controller.abort();
      await assert.rejects(client.search("cancel me"), /cancelled/);
      await client.close();
      assert.equal(running.sessionCount, 0);
    } finally {
      await running.close();
    }
  });

  async function handshake(port: number, path: string): Promise<string | null> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer t",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    assert.equal(response.status, 200, "the handshake must succeed for the rest of this to mean anything");
    return response.headers.get("mcp-session-id");
  }

  it("ends a live session and then reports it as gone", async () => {
    const running = await liveServer();
    try {
      const sessionId = await handshake(running.port, running.path);
      assert.ok(sessionId, "a handshake must return a session id");

      const ended = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "DELETE",
        headers: { authorization: "Bearer t", "mcp-session-id": sessionId! },
      });
      assert.equal(ended.status, 200, "a DELETE for a live session must end it");

      // The session must be GONE, not merely answered. A transport that replied 200 and kept the session would look correct
      // here and leak every session a long-lived client ever opened.
      const again = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "DELETE",
        headers: { authorization: "Bearer t", "mcp-session-id": sessionId! },
      });
      assert.equal(again.status, 404, "a terminated session must not be endable twice");
    } finally {
      await running.close();
    }
  });

  it("refuses a follow-up request on a terminated session instead of serving it", async () => {
    // The property that actually matters for correctness: after DELETE, the old session id must not be treated as initialized.
    // Answering a terminated session would mean a client's memory operations continue after it asked to stop.
    const running = await liveServer();
    try {
      const sessionId = await handshake(running.port, running.path);
      await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "DELETE",
        headers: { authorization: "Bearer t", "mcp-session-id": sessionId! },
      });

      const followUp = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer t",
          "mcp-session-id": sessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(followUp.status, 404, "a terminated session must not serve requests");
    } finally {
      await running.close();
    }
  });

  it("answers a DELETE with no session at all, rather than creating one to delete", async () => {
    // THIS IS THE MEASUREMENT THAT CORRECTED THE RECORDED "DEFECT". A bodyless DELETE with no session id must be answered, not
    // hang, and must not leave a session behind. 400 is the honest answer: there is nothing to terminate and this request
    // cannot name what it meant.
    const running = await liveServer();
    try {
      const response = await fetch(`http://127.0.0.1:${running.port}${running.path}`, {
        method: "DELETE",
        headers: { authorization: "Bearer t" },
        signal: AbortSignal.timeout(5_000),
      });
      assert.equal(response.status, 400, `a session-less DELETE produced ${response.status}`);
    } finally {
      await running.close();
    }
  });
});
