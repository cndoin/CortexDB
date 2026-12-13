// Exercise the installed OpenClaw runtime in an isolated process and working directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { steps, check } from "./clients/scenario.mjs";

const root = resolve(process.argv[2] || "node_modules/openclaw");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
assert.equal(pkg.name, "openclaw");
console.log(pkg.name, pkg.version);
const home = mkdtempSync(join(tmpdir(), "cortex-claw-"));
const previous = process.cwd();
try {
  for (const key of Object.keys(process.env)) {
    if (
      !/^(path|pathext|systemroot|comspec|windir|temp|tmp|tmpdir|lang|LC_ALL|SystemDrive)$/i.test(
        key,
      )
    )
      delete process.env[key];
  }
  const config = join(home, "openclaw.json");
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    OPENCLAW_HOME: home,
    OPENCLAW_STATE_DIR: home,
    OPENCLAW_CONFIG_PATH: config,
  });
  process.chdir(home);
  const db = join(home, "test memory.db");
  const raw = execFileSync(
    process.execPath,
    [cli, "mcp-config", "--target", "openclaw", "--db", db],
    { encoding: "utf8" },
  );
  writeFileSync(config, raw);
  const output = execFileSync(
    process.execPath,
    [join(root, "openclaw.mjs"), "mcp", "probe", "cortexdb", "--json"],
    { encoding: "utf8", timeout: 60000 },
  );
  const report = JSON.parse(output);
  assert.equal(report.cleanupError, undefined);
  assert.deepEqual(report.diagnostics, []);
  assert.ok(report.servers.cortexdb.tools >= 8);
  console.log("CLI probe", report.servers.cortexdb.tools, "tools");
  const cfg = JSON.parse(readFileSync(config, "utf8"));
  const { createSessionMcpRuntime } = await import(
    pathToFileURL(join(root, "dist/agents/agent-bundle-mcp-runtime.js"))
  );
  const runtime = createSessionMcpRuntime({
    cfg,
    workspaceDir: home,
    manifestRegistry: { plugins: [] },
    sessionId: "cortex-probe",
    sessionKey: "agent:main:cortex-probe",
    agentId: "main",
  });
  try {
    const catalog = await runtime.getCatalog();
    assert.deepEqual(catalog.diagnostics ?? [], []);
    console.log(catalog.tools.length, "tools discovered");
    for (const [index, [name, args]] of steps.entries()) {
      const result = await runtime.callTool("cortexdb", name, args);
      check(index, name, JSON.stringify(result));
    }
    assert.ok(existsSync(db));
    console.log("OpenClaw runtime: eight tools, nine calls passed");
  } finally {
    await runtime.dispose();
    await runtime.joinCleanup();
  }
} finally {
  process.chdir(previous);
  rmSync(home, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 300,
  });
}
