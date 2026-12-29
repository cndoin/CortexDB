// npm run build:cli && node scripts/measure-group-status.mjs
// Measure the same two synthetic profiles, excluding process startup and seeding.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const home = mkdtempSync(join(tmpdir(), "cortex-group-bench-"));
const cwd = process.cwd();
try {
  process.chdir(home);
  for (const name of Object.keys(process.env)) {
    if (/^(CORTEXDB_|CLINE_|KIRO_|GEMINI_|QWEN_|COPILOT_|XDG_|VSCODE_|CLAUDE_|CODEX_|CURSOR_|WINDSURF_|OPENCODE_)/i.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: home, XDG_CONFIG_HOME: join(home, ".config") });
  assert.equal(homedir(), home);
  mkdirSync(process.env.CODEX_HOME);
  const { inspectMemoryGroups } = await import("../dist/cli/agent-group-command.js");
  const { renderTomlBlock } = await import("../dist/cli/config-writer.js");
  const server = { runner: "node", path: fileURLToPath(new URL("../dist/mcp/server.js", import.meta.url)) };
  for (const count of [2, 20, 50]) {
    const mcpServers = {};
    let toml = '# Unrelated settings\nmodel = "example"\n';
    for (let i = 0; i < count; i++) {
      const group = "project-" + i;
      const id = "cortexdb-group-" + group;
      const entry = { command: process.execPath, args: [server.path], env: {
        CORTEXDB_PATH: join(home, ".cortexdb", "shared", group, "memory.db"),
        CORTEXDB_TOOL_PROFILE: "core", CORTEXDB_AGENT_GROUP: group,
      }};
      mcpServers[id] = entry;
      toml += "\n" + renderTomlBlock(id, entry) + "\n";
    }
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers, history: "x".repeat(64 * 1024) }));
    writeFileSync(join(home, ".codex", "config.toml"), toml);
    const times = [];
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      const status = inspectMemoryGroups(server);
      if (i) times.push(performance.now() - start);
      assert.equal(status.groups.length, count);
      assert.ok(status.groups.every(g => g.members.length === 2 && g.members.every(m => m.state === "matching")));
    }
    times.sort((a,b) => a-b);
    console.log(JSON.stringify({ groups: count, registrations: count * 2, median_ms: +times[3].toFixed(2),
      samples_ms: times.map(n => +n.toFixed(2)) }));
  }
} finally {
  process.chdir(cwd);
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
