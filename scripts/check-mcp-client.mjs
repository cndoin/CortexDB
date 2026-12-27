import { names } from "./clients/scenario.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [client, binary, mode] = process.argv.slice(2);
assert.ok(!mode || (client !== "grok" && mode === "--hook"));
assert.ok(
  ["codex", "claude", "grok"].includes(client) && binary,
  "Usage: node scripts/check-mcp-client.mjs codex|claude|grok <executable-path> [--hook]",
);
const exe = resolve(binary);
assert.ok(existsSync(exe), "Client executable missing");
assert.ok(
  existsSync(new URL("../dist/cli.js", import.meta.url)),
  "Run npm run build:cli first",
);
const run = mkdtempSync(join(tmpdir(), "cortex-client-"));
try {
  mkdirSync(join(run, "profile"), { mode: 0o700 });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|comspec|windir|temp|tmp|tmpdir|lang|LC_ALL|SystemDrive)$/i.test(
        key,
      ),
    ),
  );
  Object.assign(env, {
    HOME: run,
    USERPROFILE: run,
    APPDATA: run,
    LOCALAPPDATA: run,
    XDG_RUNTIME_DIR: run,
    NO_PROXY: "127.0.0.1,localhost",
  });
  const version = spawnSync(exe, ["--version"], {
    cwd: run,
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(version.status, 0, "Could not read client version");
  const probe = fileURLToPath(
    new URL("./clients/" + client + ".mjs", import.meta.url),
  );
  const result = spawnSync(
    process.execPath,
    [probe, run, exe, ...(mode ? [mode] : [])],
    {
      env,
      cwd: run,
      stdio: "inherit",
      timeout: 100000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, "Client probe failed");
  const rows = readFileSync(join(run, "wire.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const requests = rows.filter((r) => r.side === "request");
  const response = (request) =>
    rows.find(
      (r) =>
        r.side === "response" &&
        r.pid === request.pid &&
        request.serial !== undefined &&
        r.serial === request.serial &&
        r.method === request.method &&
        r.ok,
    );
  const handshake = requests.find((r) =>
    ["initialize", "server/discover"].includes(r.method),
  );
  assert.ok(
    handshake && response(handshake),
    "Missing successful protocol handshake",
  );
  if (handshake.method === "initialize") {
    assert.ok(
      requests.some(
        (r) =>
          r.method === "notifications/initialized" && r.pid === handshake.pid,
      ),
    );
  }
  assert.ok(
    handshake.client && (response(handshake).protocol ?? handshake.protocol),
  );
  const discovery = requests.find(
    (r) => r.method === "tools/list" && response(r)?.tools,
  );
  assert.ok(discovery, "No tool listing");
  const tools = response(discovery).tools;
  assert.deepEqual([...tools].sort(), [...new Set(names)].sort(), "expected exactly the eight canonical MCP tools");
  assert.equal(
    requests.filter((r) => r.method === "tools/call").length,
    names.length,
  );
  const calls = requests
    .filter((r) => r.method === "tools/call" && response(r))
    .map((r) => r.tool);
  assert.deepEqual(calls, names);
  for (const name of names) {
    assert.ok(
      tools.includes(name) && calls.includes(name),
      "No successful call for " + name,
    );
  }
  // Confirm the native workflow really left an independently readable store,
  // and distinguish tool success from underlying database integrity.
  const database = join(run, "test.db");
  assert.ok(existsSync(database), "native client never created the selected database");
  const checked = spawnSync(process.execPath, [
    fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
    "db-check", "--db", database,
  ], { cwd: run, env, encoding: "utf8", timeout: 20_000 });
  if (checked.error) throw checked.error;
  assert.equal(checked.status, 0, "resulting database failed integrity check");
  assert.equal(JSON.parse(checked.stdout).ok, true);
  console.log(
    JSON.stringify({
      client,
      version: version.stdout.trim().split(/\r?\n/)[0],
      ...(client === "codex" && !mode && { modelRequests: 0, executionEnvironment: "disabled" }),
      ...(mode && {
        hooks: ["UserPromptSubmit", "PreToolUse"],
      }),
      wireClient: handshake.client,
      protocol: response(handshake).protocol ?? handshake.protocol,
      handshake: handshake.method,
      tools: tools.length,
      databaseIntegrity: true,
      calls,
    }),
  );
} finally {
  rmSync(run, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
}
