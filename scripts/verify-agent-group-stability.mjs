#!/usr/bin/env node
// Synthetic sustained, actual compiled stdio group probe. Accepts source build OR
// installed package root. Output is a NEW directory, never a real user's HOME.
// Usage: node scripts/verify-agent-group-stability.mjs <package-root> <new-output-dir> [seconds=180]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const [candidateArg, outputArg, seconds = "180", ...extra] = process.argv.slice(2);
if (!candidateArg || !outputArg || extra.length || !/^\d+$/.test(seconds) || +seconds < 5 || +seconds > 900)
  throw Error("usage: verify-agent-group-stability.mjs <package-root> <new-output-dir> [5..900 seconds; >=120 for acceptance]");
const candidate = resolve(candidateArg), output = resolve(outputArg), duration = +seconds;
const manifest = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8"));
assert.equal(manifest.name, "@cndoin/cortexdb");
assert.ok(!existsSync(output), "output directory must be new (never reuse existing data)");
const cli = join(candidate, manifest.bin.cortexdb);
const server = join(candidate, "dist", "mcp", "server.js");
assert.ok(existsSync(cli) && existsSync(server), "candidate must contain compiled CLI and MCP server");
const require = createRequire(join(candidate, "package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { parse } = require("smol-toml");
const Database = require("better-sqlite3");
const sha = path => createHash("sha256").update(readFileSync(path)).digest("hex");
function distFingerprint() {
  const hash = createHash("sha256");
  function walk(relative) {
    for (const file of readdirSync(join(candidate, "dist", relative), { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const name = relative ? relative + "/" + file.name : file.name;
      if (file.isDirectory()) walk(name);
      else {
        assert.ok(file.isFile(), "dist candidate contains unexpected non-file entry");
        hash.update(name + "\0" + sha(join(candidate, "dist", name)) + "\n");
      }
    }
  }
  walk(""); return hash.digest("hex");
}
const sourceEvidence = {
  captured_at: new Date().toISOString(),
  probe_sha256: sha(fileURLToPath(import.meta.url)),
  core_files: Object.fromEntries([
    "src/cli/main.ts", "src/cli/agent-group-command.ts", "src/cli/config-writer.ts",
    "src/cli/group-export.ts", "src/cli/memory-group-name.ts", "src/cli/memory-scope.ts",
    "src/mcp/server.ts", "src/storage/location.ts", "src/storage/agent-group-location.ts"
  ].filter(path => existsSync(join(candidate,path))).map(path => [path, sha(join(candidate,path))]))
};
if (existsSync(join(candidate,".git"))) {
  sourceEvidence.git_head = execFileSync("git", ["rev-parse","HEAD"], {cwd:candidate,encoding:"utf8"}).trim();
  const list = execFileSync("git", ["ls-files","--cached","--others","--exclude-standard","-z"], {cwd:candidate,encoding:"utf8"}).split("\0").filter(Boolean);
  const hash = createHash("sha256");
  for (const file of [...new Set(list)].sort()) if (existsSync(join(candidate,file))) hash.update(file+"\0"+sha(join(candidate,file))+"\n");
  sourceEvidence.worktree_sha256_at_start = hash.digest("hex");
}
const initialArtifact = {
  cli_sha256: sha(cli), server_sha256: sha(server), dist_tree_sha256: distFingerprint(),
  manifest_sha256: sha(join(candidate, "package.json"))
};
mkdirSync(output, { recursive: true });
const home = join(output, "home"), temp = join(output, "tmp");
mkdirSync(home); mkdirSync(temp);
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL)$/i.test(key))),
  NODE_ENV: "test", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
  XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex"),
  CLAUDE_CONFIG_DIR: home, TMPDIR: temp, TMP: temp, TEMP: temp,
  NO_COLOR: "1", CORTEXDB_NEURAL: "0", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
};
const codex = join(home, ".codex", "config.toml"), claude = join(home, ".claude.json");
mkdirSync(dirname(codex)); writeFileSync(codex, "# synthetic config\n");
writeFileSync(claude, '{"mcpServers":{},"fixture":true}');
const prefix = name => "cortexdb-group-" + name;
const topic = "synthetic-group-stability";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const totalStart = performance.now();
const tally = {
  cliCalls: 0, launchConnections: 0, peakConcurrentConnections: 0, rounds: 0,
  seedWrites: 0, corrections: 0, exactReplays: 0, currentReads: 0, historyReads: 0,
  expectedConflicts: 0, gracefulRestarts: 0, hardKillRestarts: 0, membershipCycles: 0,
  membershipPreviews: 0, membershipMutations: 0, inventoryChecks: 0, failed: 0,
  externalModelCallsRequested: 0
};
const live = new Set(), databases = {}, integrity = {}, errors = [];
const events = [];
let loopStart = null, loopEnd = null, success = false;
function run(...args) {
  tally.cliCalls++;
  return execFileSync(process.execPath, [cli, ...args], { cwd: output, env, encoding: "utf8", timeout: 30000 }).trim();
}
function config(target) {
  return target === "codex" ? parse(readFileSync(codex, "utf8")).mcp_servers : JSON.parse(readFileSync(claude, "utf8")).mcpServers;
}
function memberships(group) {
  tally.inventoryChecks++;
  const s = JSON.parse(run("memory-group", "status", "--json"));
  assert.equal(s.schema_version, 1);
  return s.groups.find(g => g.name === group)?.members.filter(m => m.state === "matching").map(m => m.agent).sort() ?? [];
}
function registered(target, name) { return config(target)[name]; }
function change(op, group, target) {
  const file = target === "codex" ? codex : claude;
  const before = readFileSync(file);
  run("memory-group", op, group, "--target", target, "--dry-run"); tally.membershipPreviews++;
  assert.deepEqual(readFileSync(file), before, "preview modified config");
  run("memory-group", op, group, "--target", target); tally.membershipMutations++;
}
function dsh(group) {
  const args = group ? ["memory-group", "export", group, "--target", "deepseek-harness"]
    : ["mcp-config", "--target", "deepseek-harness", "--isolated"];
  const row = JSON.parse(run(...args))[0].insert[0];
  const c = row.config;
  if (group) assert.equal(c.serverName, prefix(group));
  return c;
}
async function connect(entry, label) {
  assert.equal(entry.command, process.execPath, label + " must use candidate compiled node launcher");
  assert.deepEqual(entry.args, [server], label);
  assert.ok(entry.env.CORTEXDB_PATH.startsWith(home + (process.platform === "win32" ? "\\" : "/")), label);
  const transport = new StdioClientTransport({ command: entry.command, args: entry.args,
    env: { ...env, ...entry.env }, stderr: "ignore" });
  const client = new Client({ name: "group-soak-" + label, version: "1" });
  const session = { client, transport, entry, label };
  live.add(session);
  await client.connect(transport, { timeout: 20000 });
  tally.launchConnections++; tally.peakConcurrentConnections = Math.max(tally.peakConcurrentConnections, live.size);
  const actual = entry.env.CORTEXDB_AGENT_GROUP ? prefix(entry.env.CORTEXDB_AGENT_GROUP) : "cortexdb";
  assert.equal(client.getServerVersion()?.name, actual, label + " identity");
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some(t => t.name === "memory_write") && tools.some(t => t.name === "memory_search"));
  if (entry.env.CORTEXDB_AGENT_GROUP) assert.equal(tools.length, 8);
  return session;
}
async function disconnect(s, hard = false) {
  if (!s || !live.has(s)) return;
  if (hard) {
    const pid = s.transport.pid;
    assert.ok(pid, "missing fixture process");
    process.kill(pid, "SIGKILL");
  }
  try { await s.client.close(); } finally { live.delete(s); }
}
async function raw(s, name, args) {
  const r = await s.client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
  return { error: !!r.isError, body: JSON.parse(r.content[0].text) };
}
async function call(s, name, args) {
  const r = await raw(s, name, args);
  assert.equal(r.error, false, JSON.stringify(r.body));
  return r.body;
}
const phrase = (name, n) => "synthetic stability memory " + name + " revision " + n;
async function expectCurrent(s, content) {
  const r = await call(s, "memory_search", { query: "synthetic stability memory", topic, top_k: 10 });
  assert.deepEqual(r.ranked.map(x => x.content), [content], s.label);
  tally.currentReads++;
}
async function seed(entry, label) {
  const s = await connect(entry, label);
  const initial = { content: phrase(label, 0), topic, request_id: "synthetic-seed" };
  const receipt = await call(s, "memory_write", initial);
  tally.seedWrites++;
  await expectCurrent(s, initial.content);
  await disconnect(s);
  databases[label] = entry.env.CORTEXDB_PATH;
  return { entry, initial, receipt };
}
async function groupSeed(name, left, right) {
  const initial = { content: phrase(name, 0), topic, request_id: "synthetic-seed" };
  const receipt = await call(left, "memory_write", initial);
  tally.seedWrites++;
  databases[name] = left.entry.env.CORTEXDB_PATH;
  await expectCurrent(left, initial.content); await expectCurrent(right, initial.content);
  return { name, left, right, initial, receipt, firstId: receipt.id, payload: initial };
}
async function step(state, n) {
  const payload = { content: phrase(state.name, n), topic, request_id: "shared-cycle-" + n,
    replaces: [state.receipt.id], strict_replaces: true };
  // Actual two independent local MCP processes simultaneously receive the same
  // key and correction. Both must return the exact same committed result.
  const pair = await Promise.all([call(state.left, "memory_write", payload), call(state.right, "memory_write", payload)]);
  assert.deepEqual(pair[0], pair[1], state.name + " same-key race mismatch");
  tally.corrections++; tally.exactReplays++;
  state.receipt = pair[0]; state.payload = payload;
}
async function readPair(s) {
  await Promise.all([expectCurrent(s.left, s.payload.content), expectCurrent(s.right, s.payload.content)]);
}
async function checkHistory(s, expected) {
  const chain = await call(s.right, "memory_history", { id: s.firstId, follow_replacements: true });
  assert.equal(chain.versions.length, expected, s.name + " lost history");
  assert.equal(chain.versions.filter(x => x.current).length, 1);
  assert.equal(chain.versions.find(x => x.current).content, s.payload.content);
  tally.historyReads++;
}
async function checkReplay(s) {
  assert.deepEqual(await call(s.right, "memory_write", s.payload), s.receipt);
  tally.exactReplays++;
}
async function replaceConnection(s, which, hard) {
  const old = s[which];
  await disconnect(old, hard);
  s[which] = await connect(old.entry, old.label);
  if (hard) tally.hardKillRestarts++; else tally.gracefulRestarts++;
  await checkReplay(s); await readPair(s); await checkHistory(s, tally.rounds + 1);
}
function dbCheck(path, expected) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const x = {
      quick_check: db.pragma("quick_check"), foreign_key_check: db.pragma("foreign_key_check"),
      memory_nodes: db.prepare("select count(*) as n from memory_nodes").get().n,
      current_nodes: db.prepare("select count(*) as n from memory_nodes where invalidated_at is null and valid_to is null").get().n,
      memory_write_requests: db.prepare("select count(*) as n from memory_write_requests").get().n,
      memory_commits: db.prepare("select count(*) as n from memory_commits").get().n,
      memory_edges: db.prepare("select count(*) as n from memory_edges").get().n,
    };
    assert.deepEqual(x.quick_check, [{ quick_check: "ok" }]);
    assert.deepEqual(x.foreign_key_check, []);
    assert.equal(x.memory_nodes, expected);
    assert.equal(x.memory_write_requests, expected);
    assert.equal(x.current_nodes, 1);
    assert.equal(x.memory_commits, expected);
    return x;
  } finally { db.close(); }
}
try {
  run("install", "--target", "codex", "--isolated");
  run("install", "--target", "claude-code", "--isolated");
  const privateEntries = [registered("codex", "cortexdb"), registered("claude-code", "cortexdb"), dsh()];
  const privateFacts = [];
  for (const [i, entry] of privateEntries.entries()) privateFacts.push(await seed(entry, ["private-a", "private-b", "private-c"][i]));
  change("join", "alpha", "codex"); change("join", "alpha", "claude-code"); change("join", "beta", "claude-code");
  const a = registered("codex", prefix("alpha")), ba = registered("claude-code", prefix("alpha"));
  const bb = registered("claude-code", prefix("beta")), cb = dsh("beta");
  assert.equal(a.env.CORTEXDB_PATH, ba.env.CORTEXDB_PATH);
  assert.equal(bb.env.CORTEXDB_PATH, cb.env.CORTEXDB_PATH);
  assert.equal(new Set([...privateEntries, a, bb].map(x => x.env.CORTEXDB_PATH)).size, 5);
  assert.equal(config("codex")[prefix("beta")], undefined);
  assert.deepEqual(memberships("alpha"), ["claude-code", "codex"]);
  // DSH export is manual: native status cannot claim it as an applied config.
  assert.deepEqual(memberships("beta"), ["claude-code"]);
  const alpha = await groupSeed("alpha", await connect(a, "a-alpha"), await connect(ba, "b-alpha"));
  const beta = await groupSeed("beta", await connect(bb, "b-beta"), await connect(cb, "c-beta"));
  loopStart = performance.now();
  let nextRestart = loopStart + 12000, nextMembership = loopStart + 30000, nextHistory = loopStart + 10000;
  while (performance.now() - loopStart < duration * 1000) {
    const n = tally.rounds + 1;
    // Four independent MCP sessions write/correct concurrently into two isolated stores.
    await Promise.all([step(alpha, n), step(beta, n)]);
    tally.rounds = n;
    await Promise.all([readPair(alpha), readPair(beta)]);
    const now = performance.now();
    if (now >= nextHistory) {
      await Promise.all([checkHistory(alpha, n + 1), checkHistory(beta, n + 1)]);
      nextHistory += 10000;
    }
    if (now >= nextRestart) {
      const index = tally.hardKillRestarts + tally.gracefulRestarts;
      // Kill only our fixture subprocess after its committed response (not a
      // mid-transaction or electrical-power-failure simulation).
      const s = index % 2 === 0 ? alpha : beta;
      const which = index % 4 < 2 ? "right" : "left";
      const hard = index % 2 === 0;
      await replaceConnection(s, which, hard);
      events.push({ type: hard ? "hard_kill_reopen" : "graceful_reopen", group: s.name, elapsed_s: (performance.now() - loopStart) / 1000 });
      nextRestart += 12000;
    }
    if (now >= nextMembership) {
      const beforePrivate = registered("claude-code", "cortexdb"), beforeBeta = registered("claude-code", prefix("beta"));
      change("leave", "alpha", "claude-code");
      assert.equal(registered("claude-code", prefix("alpha")), undefined);
      assert.deepEqual(registered("claude-code", "cortexdb"), beforePrivate);
      assert.deepEqual(registered("claude-code", prefix("beta")), beforeBeta);
      assert.deepEqual(memberships("alpha"), ["codex"]);
      // Existing old session remains valid until disconnected; other group remains live.
      await expectCurrent(alpha.right, alpha.payload.content);
      await disconnect(alpha.right);
      const freshPrivate = await connect(beforePrivate, "b-private-detached");
      await expectCurrent(freshPrivate, privateFacts[1].initial.content);
      await disconnect(freshPrivate);
      await readPair(beta);
      change("join", "alpha", "claude-code");
      assert.deepEqual(memberships("alpha"), ["claude-code", "codex"]);
      alpha.right = await connect(registered("claude-code", prefix("alpha")), "b-alpha");
      await checkReplay(alpha); await readPair(alpha); await checkHistory(alpha, n + 1);
      tally.membershipCycles++;
      events.push({ type: "leave_rejoin", group: "alpha", elapsed_s: (performance.now() - loopStart) / 1000 });
      nextMembership += 30000;
    }
    if (n % 10 === 0) {
      // The idempotency key existed already; conflicting content must not commit.
      const conflicts = await Promise.all([alpha, beta].map(s =>
        raw(s.right, "memory_write", { ...s.payload, content: s.payload.content + " altered" })));
      assert.ok(conflicts.every(x => x.error));
      tally.expectedConflicts += conflicts.length;
      await Promise.all([readPair(alpha), readPair(beta)]);
    }
    // Throttle synthetic load; this is stability, not performance benchmarking.
    await sleep(200);
  }
  loopEnd = performance.now();
  for (const group of [alpha, beta]) {
    await readPair(group); await checkHistory(group, tally.rounds + 1); await checkReplay(group);
    await disconnect(group.left); await disconnect(group.right);
  }
  for (const [i, fact] of privateFacts.entries()) {
    const s = await connect(fact.entry, "reopen-private-" + i);
    await expectCurrent(s, fact.initial.content);
    assert.deepEqual(await call(s, "memory_write", fact.initial), fact.receipt);
    tally.exactReplays++;
    await disconnect(s);
  }
  for (const [name, db] of Object.entries(databases)) integrity[name] = dbCheck(db, name.startsWith("private-") ? 1 : tally.rounds + 1);
  assert.equal(Object.keys(integrity).length, 5);
  assert.ok((loopEnd - loopStart) >= duration * 1000, "timed soak too short");
  assert.deepEqual({cli_sha256:sha(cli),server_sha256:sha(server),dist_tree_sha256:distFingerprint(),
    manifest_sha256:sha(join(candidate,"package.json"))}, initialArtifact, "candidate artifact changed during soak");
  success = true;
} catch (error) {
  tally.failed++;
  errors.push(String(error?.stack ?? error));
} finally {
  const remaining = await Promise.allSettled([...live].map(s => disconnect(s)));
  for (const result of remaining) if (result.status === "rejected") {
    tally.failed++; errors.push(String(result.reason)); success = false;
  }
  const elapsed = loopStart == null ? 0 : ((loopEnd ?? performance.now()) - loopStart) / 1000;
  const report = {
    schema_version: 1, successful: success, requested_seconds: duration, timed_seconds: elapsed,
    total_seconds: (performance.now() - totalStart) / 1000,
    acceptance_minimum_met: success && duration >= 120 && elapsed >= duration,
    candidate: { version: manifest.version, installation: candidate.split(/[\\/]/).includes("node_modules") ? "installed-package" : "compiled-source",
      ...initialArtifact },
    platform: process.platform, arch: process.arch, node: process.version, source_evidence: sourceEvidence,
    tally, events, integrity, errors,
    boundaries: ["synthetic disposable HOME only", "actual compiled local stdio MCP with 4 independent concurrent sessions",
      "native Codex/Claude configuration writes, DSH exported entry executed through MCP (not native app authenticated session)",
      "concurrent group corrections and post-commit process termination/reopen, not power failure or mid-transaction kill",
      "one machine/platform only, not throughput benchmark; local same-OS-account access is not a sandbox"]
  };
  writeFileSync(join(output, "agent-group-stability.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
  if (!success) process.exitCode = 1;
}
