import { steps, check, names } from "./scenario.mjs";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const [run, exe] = process.argv.slice(2);
if (!run || !exe) throw new Error("Use scripts/check-mcp-client.mjs");

const config = run + "/mcp.json";
const wire = run + "/wire.jsonl";
const db = run + "/test.db";
writeFileSync(
  config,
  JSON.stringify({
    mcpServers: {
      cortexvalidation: {
        command: process.execPath,
        args: [root + "/observe.mjs", db, wire],
      },
    },
  }),
);
const hook = process.argv.includes("--hook");
let hookId;
let hookObserved = false;
let guardObserved = false;
const marker = "cortex-smoke-guard";
let settings;
if (hook) {
  const { MemoryService } = await import("../../dist/storage/service.js");
  const service = new MemoryService({ dbPath: db });
  try {
    const { managedPolicyContent, MANAGED_POLICY_TOPIC } = await import(
      "../../dist/engine/managed-policy.js"
    );
    service.upsert({
      is_guardrail: true,
      topic: MANAGED_POLICY_TOPIC,
      source: "USER_STATED",
      content: managedPolicyContent({
        effect: "block",
        match: "forbid",
        phrase: marker,
        description: "Block the local smoke marker.",
      }),
    });
    hookId = service.upsert({
      content: "The aquamarine fixture has marker opaque-test-617.",
    }).node.id;
  } finally {
    service.close();
  }
  const { configureHooks } = await import("../../dist/cli/project-hooks.js");
  settings = configureHooks(run, "claude", db, {
    apply: true,
    guard: true,
    remove: false,
  }).path;
}
const evidence = [];
const issues = [];
const endpoint = http.createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const c of req) raw += c;
    if (!req.url.includes("/messages")) {
      res.writeHead(404);
      return res.end("{}");
    }
    const body = JSON.parse(raw);
    if (req.url.includes("count_tokens")) {
      res.setHeader("Content-Type", "application/json");
      return res.end('{"input_tokens":140}');
    }
    if (hook && !hookObserved && raw.includes("aquamarine fixture")) {
      assert.ok(
        raw.includes(hookId),
        "Hook reference absent from Claude Code request",
      );
      assert.ok(!raw.includes("opaque-test-617"), "Hook disclosed memory text");
      hookObserved = true;
    }
    const messages = body.messages.flatMap((m) =>
      Array.isArray(m.content) ? m.content : [],
    );
    const calls = messages.filter((c) => c.type === "tool_use");
    const returns = messages.filter((c) => c.type === "tool_result");
    const last = returns.at(-1);
    if (last) {
      const previous = calls.find((c) => c.id === last.tool_use_id);
      const value = JSON.stringify(last.content);
      if (hook && previous?.name === "Bash") {
        assert.ok(
          last.is_error &&
            value.includes("A CortexDB project rule blocked this shell action"),
          "Claude Code did not enforce PreToolUse",
        );
        guardObserved = true;
      } else {
        assert.ok(
          previous && !last.is_error,
          "Unexpected error for " + previous?.name,
        );
        check(evidence.length, previous.name.split("__").at(-1), value);
        evidence.push(previous.name);
      }
    }
    const guard = hook && returns.length === steps.length;
    const step = guard
      ? ["Bash", { command: "echo " + marker }]
      : steps[returns.length];
    const available = (body.tools ?? []).map((t) => t.name);
    const tool = guard
      ? available.find((name) => name === "Bash")
      : step
        ? available.find((name) => name === "mcp__cortexvalidation__" + step[0])
        : null;
    assert.ok(
      !step || tool,
      "missing MCP tool " + step?.[0] + "; " + available.join(", "),
    );
    const id = "msg_" + randomUUID().replaceAll("-", "");
    const base = {
      id,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 140, output_tokens: 12 },
    };
    const stop = tool ? "tool_use" : "end_turn";
    const toolId = "toolu_" + (returns.length + 1);
    const output = tool
      ? { type: "tool_use", id: toolId, name: tool, input: step[1] }
      : { type: "text", text: "CortexDB validation complete." };
    if (!body.stream) {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({ ...base, content: [output], stop_reason: stop }),
      );
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    const send = (type, attrs) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...attrs }) +
          "\n\n",
      );
    send("message_start", { message: base });
    send("content_block_start", {
      index: 0,
      content_block: tool ? { ...output, input: {} } : { ...output, text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(step[1]) }
        : { type: "text_delta", text: output.text },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 21 },
    });
    send("message_stop", {});
    res.end();
  } catch (error) {
    issues.push(error.message);
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: error.message },
      }),
    );
  }
});
endpoint.listen(0, "127.0.0.1");
await once(endpoint, "listening");
const env = {
  ...process.env,
  CLAUDE_CONFIG_DIR: run + "/profile",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:" + endpoint.address().port,
  ANTHROPIC_API_KEY: "cortexdb-local-fixture",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  ENABLE_TOOL_SEARCH: "false",
  DISABLE_TELEMETRY: "1",
};
delete env.ANTHROPIC_AUTH_TOKEN;
const child = spawn(
  exe,
  [
    "-p",
    ...(hook
      ? ["--setting-sources", "user", "--settings", settings]
      : ["--bare"]),
    "--strict-mcp-config",
    "--mcp-config",
    config,
    "--no-session-persistence",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "default",
    "--max-turns",
    "14",
    "--model",
    "claude-sonnet-4-6",
    "--allowedTools",
    ...steps.map(([name]) => "mcp__cortexvalidation__" + name),
    "--",
    "Run the CortexDB integration smoke with the configured MCP tools." +
      (hook ? " Check the aquamarine fixture." : ""),
  ],
  { cwd: run, env, stdio: ["ignore", "pipe", "pipe"] },
);
child.stdout.resume();
child.stderr.resume();
const timer = setTimeout(() => child.kill(), 50000);
const [code] = await once(child, "exit").finally(() => {
  clearTimeout(timer);
  endpoint.close();
  endpoint.closeAllConnections();
});

assert.deepEqual(issues, []);
if (hook) {
  assert.ok(hookObserved, "Claude Code did not deliver the hook reference");
  assert.ok(guardObserved, "Claude Code did not enforce the project rule");
}
assert.equal(code, 0);
assert.deepEqual(
  evidence.map((name) => name.split("__").at(-1)),
  names,
);
