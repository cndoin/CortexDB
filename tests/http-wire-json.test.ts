import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("raw REST and both MCP HTTP modes refuse ambiguous JSON before any write", { timeout: 35_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "cortex-http-wire-"));
  const db = join(root, "wire.db");
  const token = "synthetic-http-wire-token";
  const compiled = process.env.CORTEXDB_MCP_TEST_DIST === "1";
  const entry = compiled
    ? [fileURLToPath(new URL("../dist/cli.js", import.meta.url))]
    : ["--import", "tsx", fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url))];
  const children: { process: ReturnType<typeof spawn>; closed: Promise<unknown[]> }[] = [];
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: root, USERPROFILE: root, TMPDIR: root, TMP: root, TEMP: root,
    CORTEXDB_PATH: db, CORTEXDB_HTTP_PORT: "0", CORTEXDB_HTTP_TOKEN: token,
    CORTEXDB_NEURAL: "0", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  };
  async function launch(args: string[], ready: RegExp) {
    const child = spawn(process.execPath, [...entry, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const closed = once(child, "close");
    children.push({ process: child, closed });
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk.toString(); });
    child.stderr!.on("data", chunk => { output += chunk.toString(); });
    const deadline = Date.now() + 15_000;
    while (child.exitCode === null && Date.now() < deadline) {
      const match = ready.exec(output);
      if (match) return match[0];
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error("HTTP fixture failed to start: " + output);
  }

  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  async function post(url: string, body: string | Uint8Array<ArrayBuffer>, extra: Record<string, string> = {}) {
    const response = await fetch(url, {
      method: "POST", headers: { ...headers, ...extra }, body, signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
  }

  const malformed = [
    Buffer.from('{"content":"first","content":"last","request_id":"wire-key"}'),
    Buffer.from(String.raw`{"\u0063ontent":"first","content":"last","request_id":"wire-key"}`),
    Buffer.from('{"content":"would commit","links":[{"to":"first","to":"last","kind":"SUPPORTS"}],"request_id":"wire-key"}'),
    Buffer.concat([Buffer.from('{"content":"invalid '), Buffer.from([0xff]), Buffer.from(' byte","request_id":"wire-key"}')]),
    Buffer.from('{"content":"overflowing","extra":1e400,"request_id":"wire-key"}'),
    Buffer.from('{"content":"excess depth","extra":' + "[".repeat(520) + "0" + "]".repeat(520) + ',"request_id":"wire-key"}'),
  ];

  try {
    const rest = await launch(["serve", "--port", "0"], /http:\/\/127\.0\.0\.1:\d+/);
    const mcp = await launch(["mcp"], /http:\/\/127\.0\.0\.1:\d+\/mcp/);
    const stats = () => post(rest + "/v1/manage", JSON.stringify({ op: "stats" }));
    const baseline = await stats();
    assert.equal(baseline.status, 200);
    for (const bytes of malformed) {
      const result = await post(rest + "/v1/write", new Uint8Array(bytes));
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.match(result.body.error, /not valid JSON/);
    }

    // Legacy, stateful MCP is selected by initialization and session headers.
    const initialize = await post(mcp, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wire-audit", version: "1" } },
    }));
    assert.equal(initialize.status, 200);
    const session = initialize.headers.get("mcp-session-id");
    assert.ok(session);
    const legacy = { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" };
    assert.equal((await post(mcp, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), legacy)).status, 202);
    const version = "2026-07-28";
    const modern = { "mcp-protocol-version": version, "mcp-method": "tools/call", "mcp-name": "memory_write" };
    const metadata = JSON.stringify({
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "wire-audit", version: "1" },
    });
    function packet(bytes: Buffer, stateless = false) {
      return new Uint8Array(Buffer.concat([
        Buffer.from('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"memory_write","arguments":'),
        bytes, Buffer.from(stateless ? ',"_meta":' + metadata + '}}' : '}}'),
      ]));
    }
    for (const [stateless, transport] of [[false, legacy], [true, modern]] as const) {
      for (const bytes of malformed) {
        const result = await post(mcp, packet(bytes, stateless), transport);
        assert.equal(result.status, 400, JSON.stringify(result.body));
        assert.equal(result.body.jsonrpc, "2.0");
        assert.equal(result.body.id, null);
        assert.equal(result.body.error.code, -32700);
        assert.match(result.body.error.message, /not valid JSON/);
      }
    }
    const after = await stats();
    assert.deepEqual(after.body, baseline.body, "malformed raw writes changed store stats");

    // A legal Unicode write after refusals uses exactly the key we tried in
    // the malformed bodies, proving no reservation/receipt was left behind.
    const content = '合规中文 café 😀 with quoted text "content":"literal"';
    const valid = await post(rest + "/v1/write", JSON.stringify({ content, request_id: "wire-key" }));
    assert.equal(valid.status, 200);
    assert.equal(valid.body.result.content, content);
    const payload = Buffer.from(JSON.stringify({ content, request_id: "wire-key" }));
    for (const [stateless, transport] of [[false, legacy], [true, modern]] as const) {
      const replay = await post(mcp, packet(payload, stateless), transport);
      assert.equal(replay.status, 200, JSON.stringify(replay.body));
      assert.equal(replay.body.result.isError, undefined);
      assert.deepEqual(JSON.parse(replay.body.result.content[0].text), valid.body.result);
    }
    const finish = await fetch(mcp, { method: "DELETE", headers: { ...headers, ...legacy }, signal: AbortSignal.timeout(5000) });
    assert.equal(finish.status, 200);
    await finish.text();
  } finally {
    for (const child of children) {
      if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill();
      await child.closed;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
