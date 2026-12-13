import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { steps, check } from "./clients/scenario.mjs";

const cn = resolve(
  process.argv[2] || "node_modules/@continuedev/cli/dist/cn.js",
);
assert.ok(existsSync(cn), "Provide the installed cn.js path");
const home = mkdtempSync(join(tmpdir(), "cortex-continue-"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|systemroot|comspec|windir|temp|tmp|tmpdir|lang|LC_ALL|SystemDrive)$/i.test(
      k,
    ),
  ),
);
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: home,
  LOCALAPPDATA: home,
  CONTINUE_GLOBAL_DIR: join(home, ".continue"),
  NO_PROXY: "localhost,127.0.0.1",
  DO_NOT_TRACK: "1",
});
const model = "gpt-4o";
let index = 0;
let failure;
const server = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url.includes("/models"))
      return res.end(JSON.stringify({ data: [{ id: model }] }));
    if (!req.url.includes("/chat/completions")) {
      res.writeHead(404);
      return res.end("{}");
    }
    const body = JSON.parse(raw);
    const results = body.messages.filter((m) => m.role === "tool");
    const previous = results.find((m) => m.tool_call_id === "call_" + index);
    if (previous) {
      check(index, steps[index][0], JSON.stringify(previous.content));
      index++;
    }
    const step = steps[index];
    const available = (body.tools ?? []).map((t) => t.function.name);
    const tool = step && available.find((name) => name.endsWith(step[0]));
    assert.ok(
      !step || tool,
      "Missing tool " + step?.[0] + " in " + available.join(", "),
    );
    const id = "chatcmpl-test" + index;
    const callId = "call_" + index;
    const args = step && JSON.stringify(step[1]);
    const answer = "CortexDB validation complete.";
    const created = Math.floor(Date.now() / 1000);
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
  } catch (error) {
    failure ??= error;
    res.writeHead(400);
    res.end(JSON.stringify({ error: { message: error.message } }));
  }
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const db = join(home, "test memory.db");
  const config = join(home, "config.yaml");
  writeFileSync(
    config,
    JSON.stringify({
      name: "CortexDB test",
      version: "1.0.0",
      schema: "v1",
      ...JSON.parse(
        execFileSync(
          process.execPath,
          [
            resolve("dist/cli.js"),
            "mcp-config",
            "--target",
            "continue-cli",
            "--db",
            db,
          ],
          { cwd: home, env, encoding: "utf8" },
        ),
      ),
      models: [
        {
          name: "Local",
          provider: "openai",
          model,
          apiKey: "local-test",
          apiBase: "http://127.0.0.1:" + server.address().port + "/v1",
          capabilities: ["tool_use"],
        },
      ],
    }),
  );
  const child = spawn(
    process.execPath,
    [
      cn,
      "--config",
      config,
      "-p",
      "Use the CortexDB tools to verify memory operations.",
    ],
    { cwd: home, env, timeout: 90000, stdio: ["ignore", "inherit", "inherit"] },
  );
  const [code] = await once(child, "close");
  if (failure) throw failure;
  assert.equal(code, 0);
  assert.equal(index, steps.length);
  assert.ok(existsSync(db));
  console.log("Continue: eight tools, nine calls passed");
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(home, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 300,
  });
}
