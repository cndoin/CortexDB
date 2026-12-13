import { steps, check } from "./scenario.mjs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import assert from "node:assert/strict";

import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const [run, exe] = process.argv.slice(2);
if (!run || !exe) throw new Error("Use scripts/check-mcp-client.mjs");

const bridge = root + "/observe.mjs";
const db = run + "/test.db";
const config = {
  mcp_servers: {
    cortexvalidation: {
      command: process.execPath,
      args: [bridge, db, run + "/wire.jsonl"],
      startup_timeout_sec: 25,
    },
  },
  model_provider: "openai",
};
const child = spawn(exe, ["app-server", "--listen", "stdio://"], {
  cwd: run,
  env: { ...process.env, CODEX_HOME: run + "/profile" },
  stdio: ["pipe", "pipe", "pipe"],
});
let id = 0;
const waiting = new Map();

const lines = createInterface({ input: child.stdout });
child.stderr.resume();
lines.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && (msg.result !== undefined || msg.error))
      waiting.get(msg.id)?.(msg);
  } catch {}
});
function rpc(method, params) {
  const request = ++id;
  return new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error("Timeout " + method)), 30000);
    waiting.set(request, (msg) => {
      clearTimeout(timer);
      waiting.delete(request);
      if (msg.error)
        fail(new Error(JSON.stringify({ method, error: msg.error })));
      else ok(msg.result);
    });
    child.stdin.write(JSON.stringify({ id: request, method, params }) + "\n");
  });
}
try {
  await rpc("initialize", {
    clientInfo: { name: "CortexDB validation", version: "1.0.0" },
    capabilities: { experimentalApi: true },
  });
  child.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
  const start = await rpc("thread/start", {
    cwd: run,
    ephemeral: true,
    sandbox: "workspace-write",
    approvalPolicy: "never",
    config,
  });
  const threadId = start.thread.id;
  const discovered = await rpc("mcpServerStatus/list", {
    threadId,
    serverName: "cortexvalidation",
    detail: "toolsAndAuthOnly",
  });
  const server = discovered.data.find(
    (entry) => entry.name === "cortexvalidation",
  );
  assert.ok(server);
  assert.ok(
    server.tools.memory_manage &&
      server.tools.memory_write &&
      server.tools.memory_search,
  );
  const call = (tool, args) =>
    rpc("mcpServer/tool/call", {
      threadId,
      server: "cortexvalidation",
      tool,
      arguments: args,
    });
  for (const [i, [name, args]] of steps.entries()) {
    const result = await call(name, args);
    assert.ok(!result.isError, name);
    check(i, name, JSON.stringify(result));
  }
} finally {
  child.stdin.end();
  child.kill();
  lines.close();
}
