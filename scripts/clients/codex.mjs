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
const project = hook ? resolve(run, "project") : run;
let command, guardCommand;
let issued = false,
  blocked = false;
let endpoint;
let observed = false;
let hookCompleted = false;
let directProviderCalls = 0;
let expectedId;
const trusted = process.argv.includes("--reviewed-fixture");
if (hook) {
  const { configureHooks, projectHooks } = await import(
    "../../dist/cli/project-hooks.js"
  );
  const hooks = projectHooks("codex", db, true);
  guardCommand = hooks.PreToolUse[0].hooks[0].command;
  command = hooks.UserPromptSubmit[0].hooks[0].command;
  if (!trusted) {
    const { MemoryService } = await import("../../dist/storage/service.js");
    const { managedPolicyContent, MANAGED_POLICY_TOPIC } = await import(
      "../../dist/engine/managed-policy.js"
    );
    const service = new MemoryService({ dbPath: db });
    try {
      service.upsert({
        is_guardrail: true,
        topic: MANAGED_POLICY_TOPIC,
        source: "USER_STATED",
        content: managedPolicyContent({
          effect: "block",
          match: "forbid",
          phrase: "cortex-smoke-guard",
          description: "Block the local smoke marker.",
        }),
      });
    } finally {
      service.close();
    }
    config.mcp_servers = {};
    configureHooks(project, "codex", db, {
      apply: true,
      remove: false,
      guard: true,
    });
    writeFileSync(
      run + "/profile/config.toml",
      "[projects." + JSON.stringify(project) + ']\ntrust_level="trusted"\n',
      { flag: "wx" },
    );
  }
}
if (!hook) {
  // Direct App Server MCP calls need no model turn. Pin every model endpoint
  // to this loopback dead-end before App Server even starts so an accidental
  // model request cannot touch a real provider/account.
  endpoint = createServer((req,res) => {
    directProviderCalls++;
    req.resume();
    res.writeHead(503, {"content-type":"application/json"});
    res.end(JSON.stringify({error:"unexpected model request in MCP-only fixture"}));
  });
  endpoint.listen(0,"127.0.0.1");
  await once(endpoint,"listening");
  const base = "http://127.0.0.1:" + endpoint.address().port + "/v1";
  config.model_provider = "fixture";
  config.model_providers = { fixture: {
    name: "Local fixture", base_url: base, wire_api:"responses", requires_openai_auth:false,
  }};
  writeFileSync(run+"/profile/config.toml", [
    'model = "gpt-5.4"',
    'model_provider = "fixture"',
    '[analytics]',
    'enabled = false',
    '[model_providers.fixture]',
    'name = "Local fixture"',
    'base_url = '+JSON.stringify(base),
    'wire_api = "responses"',
    'requires_openai_auth = false',
    '',
  ].join("\n"), {flag:"wx"});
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
    if (issued && !blocked) {
      const output = JSON.parse(raw).input?.find(
        (item) =>
          item.type === "function_call_output" && item.call_id === "call_guard",
      );

      blocked = JSON.stringify(output ?? {}).includes(
        "A CortexDB project rule blocked this shell action",
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (!issued && observed) {
      issued = true;
      const item = {
        type: "function_call",
        name: "exec_command",
        call_id: "call_guard",
        id: "fc_guard",
        arguments: JSON.stringify({ cmd: "echo cortex-smoke-guard" }),
      };
      res.write(
        "event: response.output_item.done\ndata: " +
          JSON.stringify({
            type: "response.output_item.done",
            output_index: 0,
            item,
          }) +
          "\n\n",
      );
    }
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
  cwd: project,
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
    cwd: project,
    ephemeral: true,
    // A direct MCP call needs no execution environment. Avoid bringing up
    // a shell/filesystem sandbox helper merely to run the isolated scenario.
    ...(!hook && { environments: [] }),
    ...((trusted || !hook) && { modelProvider: "fixture", model: "gpt-5.4" }),
    sandbox: "read-only",
    approvalPolicy: "never",
    config,
  });
  const threadId = start.thread.id;
  if (hook) {
    const listed = await rpc("hooks/list", { threadId });
    const fixture = listed.data.flatMap((row) => row.hooks);
    for (const [name, cmd] of [
      ["userPromptSubmit", command],
      ["preToolUse", guardCommand],
    ]) {
      const definition = fixture.find((item) => item.command === cmd);
      assert.equal(definition?.eventName, name);
      assert.equal(
        resolve(definition.sourcePath),
        resolve(project, ".codex/hooks.json"),
      );
      assert.ok(definition.enabled);
      if (trusted) assert.equal(definition.trustStatus, "trusted");
      else {
        // Bind trust only to the two exact generated commands in this disposable profile.
        assert.match(definition.currentHash, /^sha256:[a-f0-9]{64}$/);
        writeFileSync(
          run + "/profile/config.toml",
          "[hooks.state." +
            JSON.stringify(definition.key) +
            "]\ntrusted_hash=" +
            JSON.stringify(definition.currentHash) +
            "\n",
          { flag: "a" },
        );
      }
    }
    if (!trusted) {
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
  if (!hook) assert.equal(directProviderCalls, 0, "MCP-only probe invoked the local model endpoint");
  if (hook) {
    await rpc("turn/start", {
      threadId,
      input: [{ type: "text", text: "Check the cobalt orchard notebook." }],
    });
    for (let attempt = 0; attempt < 60 && !blocked; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(blocked, "Missing PreToolUse denial");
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
