// Optional native Claude Code registration/discovery fixture, with no account/model calls.
// Usage: npm run build:cli && node scripts/check-native-claude-registration.mjs /absolute/path/to/claude
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const [exe, ...extra] = process.argv.slice(2);
assert.ok(exe && isAbsolute(exe) && existsSync(exe) && !extra.length, "pass the absolute native Claude Code executable");
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
assert.ok(existsSync(cli), "build CLI first");
const root = mkdtempSync(join(tmpdir(), "cortex-claude-registration-"));
const diagnostics = [];
const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 45_000 });
  diagnostics.push({ command, args, status: result.status, signal: result.signal, error: result.error?.message,
    stdout: result.stdout, stderr: result.stderr });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + "\n" + result.stdout);
  return result.stdout + "\n" + result.stderr;
}
function hasConnected(output) {
  return output.split(/\r?\n/).some(line => /^\s*cortexdb:/.test(line) &&
    / - (?:✔ |✓ |✅ )?Connected\s*$/.test(line));
}
function hasUntrusted(output) {
  return output.split(/\r?\n/).some(line => /^\s*cortexdb:/.test(line) &&
    /Not checked \(folder not trusted;/.test(line));
}
assert.equal(hasConnected("cortexdb: node server.js - ✗ Disconnected"), false);
assert.equal(hasConnected("cortexdb: node server.js - ✔ Connected"), true);
try {
  const home = join(root, "home"), profile = join(root, "profile with spaces");
  const workspace = join(root, "workspace"), other = join(root, "other workspace"), temp = join(root, "tmp");
  for (const dir of [home, profile, workspace, other, temp]) mkdirSync(dir);
  const defaultFile = join(home, ".claude.json"), config = join(profile, ".claude.json");
  const original = JSON.stringify({ theme: "dark", mcpServers: {}, projects: {} }) + "\n";
  const sentinel = '{"mcpServers":{"sentinel":{"command":"never-called"}}}\n';
  writeFileSync(config, original);
  writeFileSync(defaultFile, sentinel);
  const env = { ...base, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"),
    LOCALAPPDATA: join(home, "LocalAppData"), XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: profile, TMPDIR: temp, TMP: temp, TEMP: temp, NO_COLOR: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1",
    ANTHROPIC_API_KEY: "synthetic-not-a-real-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
    CORTEXDB_NEURAL: "0", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" };
  const db = join(root, "selected memory.db");
  const install = ["install", "--target", "claude-code", "--db", db, "--core-tools"];
  run(process.execPath, [cli, ...install, "--dry-run"], workspace, env);
  assert.equal(readFileSync(config, "utf8"), original);
  run(process.execPath, [cli, ...install], workspace, env);
  const installed = readFileSync(config, "utf8");
  run(process.execPath, [cli, ...install], workspace, env);
  assert.equal(readFileSync(config, "utf8"), installed);
  assert.equal(readFileSync(defaultFile, "utf8"), sentinel);
  const version = run(exe, ["--version"], workspace, env).trim();
  const get = run(exe, ["mcp", "get", "cortexdb"], workspace, env);
  assert.match(get, /Scope: User config/);
  assert.ok(get.includes("CORTEXDB_PATH=" + db), "native config resolved a different DB");
  assert.ok(get.includes("CORTEXDB_TOOL_PROFILE=core"), "native config omitted compact profile");
  const untrusted = run(exe, ["mcp", "list"], workspace, env);
  assert.ok(hasUntrusted(untrusted), "native untrusted status missing");
  assert.equal(existsSync(db), false, "untrusted profile unexpectedly started MCP");
  const settings = JSON.parse(readFileSync(config, "utf8"));
  // Trust only these synthetic test directories in the disposable profile.
  // Do not override the host's trust or managed settings globally.
  settings.projects ??= {};
  for (const dir of [workspace, other]) {
    const path = realpathSync(dir);
    settings.projects[path] = { ...(settings.projects[path] ?? {}), hasTrustDialogAccepted: true };
  }
  writeFileSync(config, JSON.stringify(settings));
  const first = run(exe, ["mcp", "list"], workspace, env);
  assert.ok(hasConnected(first), "native trusted status not Connected");
  assert.ok(existsSync(db), "native connection did not create selected database");
  const second = run(exe, ["mcp", "list"], other, env);
  assert.ok(hasConnected(second), "native second process/workspace not Connected");
  const next = run(exe, ["mcp", "get", "cortexdb"], other, env);
  assert.match(next, /Scope: User config/);
  assert.ok(next.includes("CORTEXDB_PATH=" + db), "second workspace changed selected DB");
  assert.equal(JSON.parse(run(process.execPath, [cli, "db-check", "--db", db], other, env)).ok, true);
  const doctor = JSON.parse(run(process.execPath, [cli, "doctor", "--target", "claude-code", "--db", db, "--core-tools", "--probe", "--json"], other, env));
  assert.equal(doctor.status, "ready");
  assert.equal(doctor.checks.find(x => x.id === "mcp_probe").reason, "probe_discovered");
  assert.equal(readFileSync(defaultFile, "utf8"), sentinel);
  console.log(JSON.stringify({ version, nativeUserScope: true, isolatedProfile: true, defaultPreserved: true,
    secondInstallIdentical: true, untrusted: "Not checked", untrustedDatabaseCreated: false, trusted: "Connected",
    secondProcessOtherWorkspace: "Connected", selectedDatabase: true, databaseIntegrity: true, doctorReadOnlyDiscovery: true,
    modelCalls: 0, nativeModelToolCalls: "not exercised by this registration fixture" }));
} catch (error) {
  // Every path/config/credential in diagnostics is synthetic, created above.
  console.error(JSON.stringify({ fixture: "Claude Code isolated native registration", diagnostics }, null, 2));
  throw error;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
