#!/usr/bin/env node
/**
 * Independent installed-package setup smoke test, no personal settings or models.
 *
 *   npm run build:cli
 *   npm pack --ignore-scripts --pack-destination <temp-folder>
 *   npm install --prefix <temp-folder>/consumer --ignore-scripts <tarball>
 *   node scripts/smoke-installed-agents.mjs <temp-folder>/consumer/node_modules/@cndoin/cortexdb [absolute-codex-binary]
 *
 * Codex's actual local `mcp get` parser is exercised only if the binary is provided.
 * Other hosts are not claimed as native-tested: all twenty configuration exports are
 * launched and independently validated over newline-delimited JSON-RPC, without model calls.
 * The read-only doctor discovery also checks unchanged DB and registration bytes.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const [installed, nativeCodex, ...extra] = process.argv.slice(2);
if (!installed || extra.length || (nativeCodex && !isAbsolute(nativeCodex))) {
  console.error("usage: node scripts/smoke-installed-agents.mjs <installed-package-root> [absolute-codex-binary]");
  process.exit(2);
}
// Node resolves ESM module paths through symlinks (e.g. macOS /var).
// Compare the launcher against the existing package's actual directory.
const packageRoot = realpathSync(resolve(installed));
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
const headless = manifest.private === true && manifest.cortexdb_experiment?.profile === "agent-only";
assert.equal(manifest.name, headless ? "@cndoin/cortexdb-agent-local-experiment" : "@cndoin/cortexdb");
const binName = headless ? "cortexdb-agent-local-experiment" : "cortexdb";
assert.ok(packageRoot.split(sep).includes("node_modules"), "use a disposable installed package, not a source checkout");
const cli = join(packageRoot, manifest.bin[binName]);
assert.ok(existsSync(cli), "compiled CLI missing");
const root = mkdtempSync(join(tmpdir(), "cortex-installed-agents-"));
const home = join(root, "home");
const workspace = join(root, "workspace");
const other = join(root, "other");
const codexHome = join(home, "codex-profile");
const scratch = join(root, "tmp");
for (const dir of [home, workspace, other, scratch, codexHome]) mkdirSync(dir);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"),
  LOCALAPPDATA: join(home, "LocalAppData"), XDG_CONFIG_HOME: join(home, ".config"),
  COPILOT_HOME: join(home, ".copilot"), CODEX_HOME: codexHome,
  TMPDIR: scratch, TMP: scratch, TEMP: scratch, NO_COLOR: "1",
  CORTEXDB_NEURAL: "0", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  npm_config_offline: "true",
});

function run(command, args, options = {}) {
  const child = spawnSync(command, args, {
    cwd: workspace, env, encoding: "utf8", timeout: 20_000, ...options,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, `${args[0]} failed: ${child.stderr}\n${child.stdout}`);
  return child.stdout.trim();
}
const cliRun = (...args) => run(process.execPath, [cli, ...args]);

// Exercise the exact configured launcher without PATH resolution or an SDK substituting
// its own command. A non-JSON stdout line is a protocol failure, not informational output.
async function withWire(entry, job) {
  assert.ok(isAbsolute(entry.command), "compiled installer must resolve the node executable");
  assert.ok(entry.args?.length && isAbsolute(entry.args[0]), "server path must be absolute");
  assert.ok(entry.args[0].startsWith(packageRoot + sep), "agent points outside installed package");
  const emptyPath = join(root, "empty-path");
  mkdirSync(emptyPath, { recursive: true });
  const child = spawn(entry.command, entry.args, {
    cwd: entry.cwd ?? other,
    env: { ...env, ...entry.env, PATH: emptyPath },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const exited = new Promise(resolveExit => child.once("close", (code, signal) => resolveExit({ code, signal })));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let error;
  let stderr = "";
  let id = 0;
  const pending = new Map();
  const failAll = (problem) => {
    error ??= problem;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  child.once("error", failAll);
  child.stdin.on("error", failAll);
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-8_000); });
  lines.on("line", line => {
    try {
      const row = JSON.parse(line);
      assert.equal(row.jsonrpc, "2.0");
      assert.ok(pending.has(row.id), "unknown response id");
      const request = pending.get(row.id);
      pending.delete(row.id);
      if (row.error) request.reject(new Error(JSON.stringify(row.error)));
      else request.resolve(row.result);
    } catch (problem) { failAll(problem); }
  });
  child.once("exit", (code) => failAll(new Error(`server exited ${code}: ${stderr}`)));
  function request(method, params) {
    if (error) return Promise.reject(error);
    const requestId = ++id;
    return new Promise((resolveResponse, reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(new Error(`${method} timed out: ${stderr}`)); }, 20_000);
      pending.set(requestId, {
        resolve: value => { clearTimeout(timer); resolveResponse(value); },
        reject: problem => { clearTimeout(timer); reject(problem); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    });
  }
  async function call(name, args) {
    const result = await request("tools/call", { name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(result.content[0].type, "text");
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.error, undefined, JSON.stringify(payload));
    return payload;
  }
  try {
    const handshake = await request("initialize", {
      protocolVersion: "2025-03-26", capabilities: {},
      clientInfo: { name: "installed-agent-probe", version: "1" },
    });
    assert.ok(handshake.serverInfo.name);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const { tools } = await request("tools/list", {});
    assert.equal(tools.length, 8, "core tool profile");
    await job(call);
    assert.equal(error, undefined);
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
    const final = setTimeout(() => child.kill("SIGKILL"), 2_000);
    await exited;
    clearTimeout(final);
  }
}

try {
  // Check actual POSIX npm bin link in addition to node dist/cli wrapper.
  const npmBin = join(dirname(dirname(packageRoot)), ".bin", binName);
  let binLinked = false;
  if (process.platform !== "win32") {
    assert.ok(existsSync(npmBin), "npm did not install executable link");
    assert.equal(run(npmBin, ["--version"]), manifest.version);
    binLinked = true;
  }
  assert.equal(cliRun("--version"), manifest.version);
  // A requested actual registration that skipped every config is a failure, whereas a
  // preview is allowed to report a skip. Do not lead users to restart an unconfigured host.
  const skipped = spawnSync(process.execPath, [cli, "install", "--target", "gemini"], {
    cwd: workspace, env, encoding: "utf8", timeout: 20_000,
  });
  if (skipped.error) throw skipped.error;
  assert.equal(skipped.status, 1, "actual named-target no-op incorrectly succeeded");
  assert.match(skipped.stdout, /No agent was configured/);
  assert.doesNotMatch(skipped.stdout, /Restart the agent/);
  cliRun("install", "--target", "gemini", "--dry-run");
  assert.ok(!existsSync(join(home, ".gemini", "settings.json")), "skipped preview created agent settings");
  // The audit writer must never append to its selected config, even through a hardlink.
  // This failed by corrupting valid JSON on the packed adapter baseline.
  const collision = join(workspace, "synthetic-config.jsonl");
  const collisionContent = '{"mcpServers":{},"sentinel":"synthetic"}\n';
  writeFileSync(collision, collisionContent);
  const collisionLogs = [collision];
  if (process.platform !== "win32") {
    const alias = join(workspace, "synthetic-audit-alias.jsonl");
    linkSync(collision, alias);
    collisionLogs.push(alias);
  }
  for (const auditFile of collisionLogs) {
    const failed = spawnSync(process.execPath, [cli, "install", "--target", "claude-code",
      "--config", collision, "--audit-log", auditFile], {
      cwd: workspace, env, encoding: "utf8", timeout: 20_000,
    });
    if (failed.error) throw failed.error;
    assert.notEqual(failed.status, 0, "audit/config collision incorrectly succeeded");
    assert.equal(readFileSync(collision, "utf8"), collisionContent, "audit log mutated selected config");
    assert.equal(readFileSync(auditFile, "utf8"), collisionContent, "audit alias mutated configuration");
  }
  const relativeDb = join("nested memory", "fixture 数据.db");
  // The spawned child resolves a relative path against its physical cwd.
  // Resolve only that existing directory, not the deliberately absent DB.
  const db = join(realpathSync(workspace), relativeDb);
  const config = join(workspace, ".mcp.json");
  const configOptions = ["--target", "claude-code", "--project-only", "--create", "--db", relativeDb, "--core-tools"];
  cliRun("install", ...configOptions, "--dry-run");
  assert.ok(!existsSync(config) && !existsSync(db), "dry run created files");
  cliRun("install", ...configOptions);
  assert.ok(!existsSync(join(home, ".claude.json")), "project-only changed home config");
  assert.ok(!existsSync(db), "installation opened the database");
  const original = readFileSync(config, "utf8");
  cliRun("install", ...configOptions);
  assert.equal(readFileSync(config, "utf8"), original, "same install changed config");
  const doctorOptions = ["doctor", "--target", "claude-code", "--project-only", "--db", relativeDb, "--core-tools"];
  cliRun(...doctorOptions);
  const absentProbe = spawnSync(process.execPath, [cli, ...doctorOptions, "--probe"], {
    cwd: workspace, env, encoding: "utf8", timeout: 20_000,
  });
  if (absentProbe.error) throw absentProbe.error;
  assert.equal(absentProbe.status, 1, "probe must not create an absent database");
  assert.match(absentProbe.stdout, /existing regular database/);
  assert.ok(!existsSync(db), "read-only probe created a database");
  const entry = JSON.parse(original).mcpServers.cortexdb;
  assert.equal(entry.env.CORTEXDB_PATH, db, "relative DB must resolve at install time");
  assert.equal(entry.env.CORTEXDB_TOOL_PROFILE, "core");

  let receipt;
  const content = "Synthetic installed-agent memory, cobalt compass.";
  const payload = { content, topic: "installed-agent-smoke", request_id: "installed-agent-request" };
  await withWire(entry, async call => {
    receipt = await call("memory_write", payload);
    assert.ok(receipt.id && receipt.commit);
  });
  assert.ok(existsSync(db), "the selected DB was not created");
  assert.ok(!existsSync(join(other, "data", "cortexdb.db")), "server used launch-directory DB");
  assert.ok(!existsSync(join(home, ".cortexdb", "memory.db")), "server used home DB");
  await withWire(entry, async call => {
    assert.deepEqual(await call("memory_write", payload), receipt, "replayed receipt changed after restart");
    const found = await call("memory_search", { query: "cobalt compass", topic: payload.topic });
    assert.ok(found.ranked.some(row => row.id === receipt.id && row.content === content));
  });

  // Verify the new bounded discovery mode independently on the installed binary
  // and on the selected, populated database. It may only discover read-only tools.
  const priorDb = readFileSync(db);
  const priorConfig = readFileSync(config, "utf8");
  const readOnlyProbe = cliRun(...doctorOptions, "--probe");
  assert.match(readOnlyProbe, /read-only discovery verified \(5 tools; native Agent approval not checked\)/);
  assert.deepEqual(readFileSync(db), priorDb, "read-only probe changed database bytes");
  assert.equal(readFileSync(config, "utf8"), priorConfig, "read-only probe changed registration");
  const secret = "synthetic-probe-secret-never-log";
  const guardedProbe = spawnSync(process.execPath, [cli,...doctorOptions,"--probe"], {
    cwd: workspace, env:{...env,CORTEXDB_ENCRYPTION_KEY:secret}, encoding:"utf8",timeout:20_000,
  });
  if (guardedProbe.error) throw guardedProbe.error;
  assert.equal(guardedProbe.status, 1);
  assert.match(guardedProbe.stdout, /advanced environment settings/);
  assert.ok(!(guardedProbe.stdout + guardedProbe.stderr).includes(secret), "probe leaked advanced env");
  assert.deepEqual(readFileSync(db), priorDb, "refused probe changed database bytes");

  // Exercise every exported format against the exact installed command, not
  // a source checkout or an SDK launcher chosen by the test. Only Codex below
  // has native host discovery evidence; these are direct stdio checks.
  const targets = ["claude-code","codex","cursor","windsurf","devin","cline","roo-code",
    "copilot","continue","claude-desktop","gemini","qwen-code","kiro","opencode","opencode-v1","openclaw",
    "hermes","continue-cli","langchain","deepseek-harness"];
  function decodeExport(target, stdout) {
    if (target === "codex") {
      // Parse only the bounded TOML fragment generated by our own command.
      const command = JSON.parse(stdout.match(/^command = (.+)$/m)[1]);
      const args = JSON.parse(stdout.match(/^args = (.+)$/m)[1]);
      const environment = {};
      for (const line of stdout.split("\n")) if (/^CORTEXDB_[A-Z_]+ = /.test(line)) {
        const [key, value] = line.split(/ = (.*)/s);
        environment[key] = JSON.parse(value);
      }
      return { command, args, env: environment };
    }
    const data = JSON.parse(stdout);
    if (target === "opencode" || target === "opencode-v1") {
      const server = target === "opencode" ? data.mcp.servers.cortexdb : data.mcp.cortexdb;
      return { command:server.command[0], args:server.command.slice(1), env:server.environment };
    }
    if (target === "openclaw") return data.mcp.servers.cortexdb;
    if (target === "hermes") return data.mcp_servers.cortexdb;
    if (target === "deepseek-harness") {
      assert.equal(data.length, 1);
      const [plugin] = data[0].insert;
      assert.equal(data[0].insert.length, 1);
      assert.equal(plugin.id, "memory-cortexdb");
      assert.equal(plugin.name, "@deepseek-ai/dsh-mcp-client");
      assert.equal(plugin.config.serverName, "cortexdb");
      assert.equal(plugin.config.transport, "stdio");
      assert.equal(plugin.config.expandTemplates, false);
      assert.ok(isAbsolute(plugin.config.cwd));
      return plugin.config;
    }
    if (target === "langchain") return data.cortexdb;
    if (target === "continue-cli") return data.mcpServers[0];
    if (target === "cline") return data.mcpServers.cortexdb.transport;
    return data.mcpServers.cortexdb;
  }
  const dshHome = join(home, ".dsh");
  mkdirSync(dshHome);
  env.DSH_HOME = dshHome;
  const dshPatch = join(dshHome, "cordis.patch.yml");
  const dshSentinel = "# unrelated synthetic DSH patch\n[]\n";
  writeFileSync(dshPatch, dshSentinel);
  const dshAliasOptions = ["--db", join(root, "dsh alias 数据.db"), "--core-tools"];
  assert.equal(cliRun("mcp-config", "--target", "dsh", ...dshAliasOptions),
    cliRun("mcp-config", "--target", "deepseek-harness", ...dshAliasOptions));
  for (const command of ["install", "doctor"]) {
    const refused = spawnSync(process.execPath, [cli, command, "--target", "dsh"], {
      cwd: workspace, env, encoding: "utf8", timeout: 20_000,
    });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /export-only/);
    assert.equal(readFileSync(dshPatch, "utf8"), dshSentinel);
  }
  const verifiedExports = [];
  for (const target of targets) {
    const exportDb = join(root, "exports", target + ".db");
    const exported = decodeExport(target,cliRun("mcp-config","--target",target,"--db",exportDb,"--core-tools"));
    assert.equal(exported.env.CORTEXDB_PATH, exportDb);
    assert.equal(exported.env.CORTEXDB_TOOL_PROFILE, "core");
    assert.ok(!existsSync(exportDb), "config export opened database");
    let dshReceipt;
    await withWire(exported, async call => {
      const stats = await call("memory_manage",{op:"stats"});
      assert.equal(stats.nodes,0, target + " must see its own empty database");
      if (target === "deepseek-harness") {
        dshReceipt = await call("memory_write", payload);
        assert.ok(dshReceipt.id && dshReceipt.commit);
      }
    });
    if (target === "deepseek-harness") {
      await withWire(exported, async call => {
        assert.deepEqual(await call("memory_write", payload), dshReceipt);
        const found = await call("memory_search", { query: "cobalt compass", topic: payload.topic });
        assert.ok(found.ranked.some(row => row.id === dshReceipt.id && row.content === content));
      });
      assert.equal(readFileSync(dshPatch, "utf8"), dshSentinel);
    }
    assert.ok(existsSync(exportDb), target + " selected DB was not created");
    verifiedExports.push(target);
  }

  let nativeVersion = null;
  if (nativeCodex) {
    const nativeConfig = join(codexHome, "config.toml");
    writeFileSync(nativeConfig, "# isolated native profile\n");
    const nativeOptions = ["--target", "codex", "--db", relativeDb, "--core-tools"];
    cliRun("install", ...nativeOptions);
    nativeVersion = run(nativeCodex, ["--version"]);
    const native = JSON.parse(run(nativeCodex, ["mcp", "get", "cortexdb", "--json"]));
    assert.equal(native.enabled, true);
    assert.equal(native.transport.type, "stdio");
    assert.equal(native.transport.env.CORTEXDB_PATH, db);
    assert.equal(native.transport.env.CORTEXDB_TOOL_PROFILE, "core");
    const nativeDbBefore = readFileSync(db);
    const nativeConfigBefore = readFileSync(nativeConfig,"utf8");
    assert.match(cliRun("doctor", ...nativeOptions, "--probe"),/read-only discovery verified \(5 tools;/);
    assert.deepEqual(readFileSync(db), nativeDbBefore);
    assert.equal(readFileSync(nativeConfig,"utf8"),nativeConfigBefore);
    await withWire(native.transport, async call => {
      assert.deepEqual(await call("memory_write", payload), receipt);
    });
  }
  console.log(JSON.stringify({
    version: manifest.version, binLinked, coreTools: 8,
    dryRunClean: true, missingTargetFails: true, auditCollisionRefused: true, projectOnly: true, stableReinstall: true, doctor: true,
    exactCommandWithoutPath: true, selectedDb: true, restartReplay: true, search: true,
    readOnlyProbeTools:5, readOnlyProbeDbBytesUnchanged:true, advancedProbeRefused:true,
    configExports:verifiedExports, nativeCodex: nativeVersion, modelCalls: 0,
    scope: "installed package CLI + raw stdio and optional Codex native config discovery",
  }));
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
