import { steps, check, names } from "./scenario.mjs";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL(".", import.meta.url));
const [run, exe] = process.argv.slice(2);
if (!run || !exe) throw new Error("Use scripts/check-mcp-client.mjs");
mkdirSync(run + "/.cursor", { recursive: true });
const wire = run + "/wire.jsonl";
const db = run + "/test.db";
writeFileSync(
  run + "/.cursor/mcp.json",
  JSON.stringify({
    mcpServers: {
      cortexvalidation: {
        command: process.execPath,
        args: [root + "/observe.mjs", db, wire],
      },
    },
  }),
);
const model = "grok-4-1-fast-reasoning";
const evidence = [];
const issues = [];
const issued = new Map();
const seen = new Set();
const inspected = new Set();
const endpoint = http.createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const c of req) raw += c;
    const path = req.url;
    res.setHeader("Content-Type", "application/json");
    if (path.includes("/models"))
      return res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: model, object: "model", owned_by: "xai", created: 1 }],
        }),
      );
    if (!path.includes("responses") && !path.includes("chat/completions")) {
      res.writeHead(404);
      return res.end("{}");
    }
    const body = JSON.parse(raw);
    const chat = path.includes("chat/completions");
    const input = chat ? body.messages : body.input;
    const returns = Array.isArray(input)
      ? input.filter(
          (m) => m.type === "function_call_output" || m.role === "tool",
        )
      : [];
    for (const returned of returns) {
      const ref = returned.call_id ?? returned.tool_call_id;
      const outcome = issued.get(ref);
      if (!outcome || seen.has(ref)) continue;
      seen.add(ref);
      const value = JSON.stringify(returned.output ?? returned.content);
      if (outcome.lookup) {
        assert.ok(
          value.includes(outcome.name),
          "MCP lookup missing " + outcome.name + ": " + value.slice(0, 650),
        );
        inspected.add(outcome.name);
      } else {
        check(evidence.length, outcome.name, value);
        evidence.push(outcome.name);
      }
    }
    const step = steps[evidence.length];
    const available = (body.tools ?? [])
      .map((t) => t.name ?? t.function?.name)
      .filter(Boolean);
    const lookup = step && !inspected.has(step[0]);
    const tool = step
      ? available.find(
          (name) => name === (lookup ? "GetMcpTools" : "CallMcpTool"),
        )
      : null;
    if (available.includes("session_title") && available.length === 1) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end('{"error":{"message":"No title probe in local fixture"}}');
    }
    assert.ok(
      !step || tool,
      "missing MCP tool " + step?.[0] + "; " + available.join(", "),
    );
    const id = "resp_" + randomUUID().replaceAll("-", "");
    const created = Math.floor(Date.now() / 1000);
    const callId = "call_" + issued.size;
    if (tool) issued.set(callId, { lookup, name: step[0] });
    const itemId = (tool ? "fc_" : "msg_") + issued.size;
    const answer = "CortexDB validation complete.";
    const args = tool
      ? JSON.stringify({
          server: "cortexvalidation",
          toolName: step[0],
          ...(lookup
            ? {}
            : {
                description: "Validate isolated CortexDB test memory.",
                arguments: step[1],
              }),
        })
      : "";
    const output = tool
      ? {
          id: itemId,
          type: "function_call",
          call_id: callId,
          name: tool,
          arguments: args,
          status: "completed",
        }
      : {
          id: itemId,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: answer, annotations: [] }],
        };
    const response = {
      id,
      object: "response",
      created_at: created,
      model: body.model,
      status: "completed",
      output: [output],
      parallel_tool_calls: false,
      metadata: {},
      usage: {
        input_tokens: 140,
        output_tokens: 21,
        total_tokens: 161,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
    if (chat) {
      const chunk = (delta, finish_reason = null) => ({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta, finish_reason }],
      });
      const calls = tool
        ? [
            {
              index: 0,
              id: callId,
              type: "function",
              function: { name: tool, arguments: args },
            },
          ]
        : undefined;
      const delta = {
        role: "assistant",
        content: tool ? null : answer,
        tool_calls: calls,
      };
      if (!body.stream)
        return res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            model,
            choices: [
              {
                index: 0,
                message: delta,
                finish_reason: tool ? "tool_calls" : "stop",
              },
            ],
          }),
        );
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify(chunk(delta)) + "\n\n");
      res.write(
        "data: " +
          JSON.stringify(chunk({}, tool ? "tool_calls" : "stop")) +
          "\n\n",
      );
      return res.end("data: [DONE]\n\n");
    }
    if (!body.stream) return res.end(JSON.stringify(response));
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    let sequence_number = 0;
    const send = (type, attrs) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({
            type,
            sequence_number: sequence_number++,
            ...attrs,
          }) +
          "\n\n",
      );
    send("response.created", {
      response: { ...response, status: "in_progress", output: [], usage: null },
    });
    send("response.output_item.added", {
      output_index: 0,
      item: tool
        ? { ...output, arguments: "", status: "in_progress" }
        : { ...output, content: [], status: "in_progress" },
    });
    if (tool) {
      send("response.function_call_arguments.delta", {
        item_id: itemId,
        output_index: 0,
        delta: args,
      });
      send("response.function_call_arguments.done", {
        item_id: itemId,
        output_index: 0,
        arguments: args,
        name: tool,
      });
    } else {
      const part = { type: "output_text", text: "", annotations: [] };
      send("response.content_part.added", {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part,
      });
      send("response.output_text.delta", {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        delta: answer,
        logprobs: [],
      });
      send("response.output_text.done", {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: answer,
        logprobs: [],
      });
      send("response.content_part.done", {
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { ...part, text: answer },
      });
    }
    send("response.output_item.done", { output_index: 0, item: output });
    send("response.completed", { response });
    res.end();
  } catch (error) {
    issues.push(error.message);
    if (!res.headersSent)
      res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: { message: error.message, type: "invalid_request_error" },
      }),
    );
  }
});
endpoint.listen(0, "127.0.0.1");
await once(endpoint, "listening");
const base = "http://127.0.0.1:" + endpoint.address().port + "/v1";
const env = {
  ...process.env,
  GROK_HOME: run + "/profile",
  GROK_CLAUDE_MCPS_ENABLED: "false",
  GROK_CLAUDE_HOOKS_ENABLED: "false",
  GROK_CLAUDE_SKILLS_ENABLED: "false",
  GROK_CLAUDE_RULES_ENABLED: "false",
  GROK_CLAUDE_AGENTS_ENABLED: "false",
  GROK_CURSOR_HOOKS_ENABLED: "false",
  XAI_API_KEY: "cortexdb-local-fixture",
  GROK_XAI_API_BASE_URL: base,
  GROK_MODELS_BASE_URL: base,
};
const flags = [
  "--trust",
  "--no-memory",
  "--no-subagents",
  "--disable-web-search",
  "--permission-mode",
  "dontAsk",
  "-m",
  model,
  "--output-format",
  "stream-json",
];
for (const [name] of steps)
  flags.push("--allowed-tools", "MCPTool(cortexvalidation__" + name + ")");
flags.push("-p", "Use the CortexDB validation MCP tools.");
const child = spawn(exe, flags, {
  cwd: run,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.resume();
child.stderr.resume();
const timer = setTimeout(() => child.kill(), 45000);
const [code] = await once(child, "exit").finally(() => {
  clearTimeout(timer);
  endpoint.close();
  endpoint.closeAllConnections();
});

assert.equal(code, 0);
assert.deepEqual(
  evidence.map((name) => name.split("__").at(-1)),
  names,
);
assert.deepEqual(issues, []);
