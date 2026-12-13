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
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
const hook = process.argv.includes("--hook");
let command;
let endpoint;
let observed = false;
let hookCompleted = false;
let expectedId;
const trusted = process.argv.includes("--reviewed-fixture");
if (hook) {
  const { projectHooks } = await import("../../dist/cli/project-hooks.js");
  const hooks = projectHooks("codex", db);
  command = hooks.UserPromptSubmit[0].hooks[0].command;
  if (!trusted) {
    config.mcp_servers = {};
    writeFileSync(run + "/profile/hooks.json", JSON.stringify({ hooks }), {
      flag: "wx",
    });
  }
}
if (trusted) {
  endpoint = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (
      expectedId &&
      raw.includes(expectedId) &&
      raw.includes("cobalt orchard") &&
      !raw.includes("zinc clasp")
    )
      observed = true;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = {
      type: "response.completed",
      response: { id: "resp_fixture", status: "completed", output: [] },
    };
    res.end(
      "event: response.completed\ndata: " + JSON.stringify(event) + "\n\n",
    );
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  config.model_provider = "fixture";
  config.model_providers = {
    fixture: {
      name: "Local fixture",
      base_url: "http://127.0.0.1:" + endpoint.address().port + "/v1",
      wire_api: "responses",
      requires_openai_auth: false,
    },
  };
}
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
    if (
      msg.method === "hook/completed" &&
      msg.params.run.eventName === "userPromptSubmit"
    ) {
      hookCompleted = msg.params.run.status === "completed";
    }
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
    ...(trusted && { modelProvider: "fixture", model: "gpt-5.4" }),
    sandbox: "read-only",
    approvalPolicy: "never",
    config,
  });
  const threadId = start.thread.id;
  if (hook) {
    const listed = await rpc("hooks/list", { threadId });
    const definition = listed.data
      .flatMap((row) => row.hooks)
      .find((row) => row.command === command);
    assert.equal(definition?.eventName, "userPromptSubmit");
    assert.equal(
      resolve(definition.sourcePath),
      resolve(run, "profile/hooks.json"),
    );
    assert.ok(definition.enabled);
    // Review only the exact command generated in this disposable CODEX_HOME.
    // Reload the same profile so Codex verifies the hash before the prompt turn.
    if (!trusted) {
      assert.match(definition.currentHash, /^sha256:[a-f0-9]{64}$/);
      writeFileSync(
        run + "/profile/config.toml",
        "[hooks.state." +
          JSON.stringify(definition.key) +
          "]\ntrusted_hash=" +
          JSON.stringify(definition.currentHash) +
          "\n",
        { flag: "wx" },
      );
      child.stdin.end();
      child.kill();
      const again = spawn(
        process.execPath,
        [process.argv[1], run, exe, "--hook", "--reviewed-fixture"],
        { stdio: "inherit" },
      );
      const [code] = await once(again, "exit");
      assert.equal(code, 0);
      process.exit(0);
    }
    assert.equal(definition.trustStatus, "trusted");
  }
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
    if (i === 0)
      expectedId = JSON.stringify(result).match(/mem_[0-9a-f-]{36}/i)?.[0];
  }
  if (hook) {
    await rpc("turn/start", {
      threadId,
      input: [{ type: "text", text: "Check the cobalt orchard notebook." }],
    });
    for (let attempt = 0; attempt < 100 && !observed; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(hookCompleted, "Expected successful UserPromptSubmit completion");
    assert.ok(
      observed,
      "Expected the memory reference in the local model request",
    );
  }
} finally {
  endpoint?.close();
  endpoint?.closeAllConnections();
  child.stdin.end();
  await Promise.race([
    once(child, "exit"),
    new Promise((ok) => setTimeout(ok, 1200)),
  ]);
  child.kill();
  lines.close();
}
