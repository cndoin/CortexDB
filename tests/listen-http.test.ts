import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { listenHttp } from "../src/mcp/listen.js";

test("automatic HTTP binding retries a fetch-blocked port before announcing readiness", async () => {
  const server = createServer((_request, response) => response.end("ready"));
  const address = server.address.bind(server);
  let calls = 0;
  server.address = () => ++calls === 1 ? { address: "127.0.0.1", family: "IPv4", port: 6000 } : address();
  try {
    const port = await listenHttp(server, "127.0.0.1", 0);
    assert.ok(calls >= 2);
    assert.equal(await (await fetch("http://127.0.0.1:" + port)).text(), "ready");
    assert.equal(server.listenerCount("error"), 0);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("exhausted dynamic port retries release the listener", async () => {
  const server = createServer();
  server.address = () => ({ address: "127.0.0.1", family: "IPv4", port: 10080 });
  await assert.rejects(listenHttp(server, "127.0.0.1", 0), /eight attempts/);
  assert.equal(server.listening, false);
});
