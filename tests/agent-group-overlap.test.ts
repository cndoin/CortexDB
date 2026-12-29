import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, symlinkSync, unlinkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

type Entry = { command: string; args: string[]; env: Record<string, string>; };
type Target = "codex" | "claude-code";
type Inventory = {
  schema_version: number;
  groups: { name: string; members: { agent: string; state: string }[] }[];
  agents: { agent: string; state: string; private: string }[];
};
const key = (group: string) => "cortexdb-group-" + group;
const entrypoint = fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url));
const compiled = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const compiledServer = fileURLToPath(new URL("../dist/mcp/server.js", import.meta.url));
const third = existsSync(compiledServer) ? "deepseek-harness" : "hermes";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "cortex-group-overlap-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
    value !== undefined && !name.startsWith("CORTEXDB_"))) as NodeJS.ProcessEnv & Record<string, string>;
  Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, ".config"), CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: home,
    NODE_ENV: "test", CORTEXDB_NEURAL: "0", NO_COLOR: "1" });
  const paths = { codex: join(home, ".codex", "config.toml"), "claude-code": join(home, ".claude.json") };
  mkdirSync(dirname(paths.codex));
  writeFileSync(paths.codex, "# preserve unrelated comment\n[mcp_servers.unrelated]\ncommand = \"untouched\"\n");
  writeFileSync(paths["claude-code"], JSON.stringify({ mcpServers: { unrelated: { command: "untouched" } }, fixture: true }));
  function raw(...args: string[]) {
    // Follow the CI dist toggle; source tests otherwise exercise the actual source CLI.
    const launcher = process.env.CORTEXDB_MCP_TEST_DIST === "1" && existsSync(compiled)
      ? [compiled] : ["--import", import.meta.resolve("tsx"), entrypoint];
    return spawnSync(process.execPath, [...launcher, ...args], {
      cwd: home, env, encoding: "utf8", timeout: 30000
    });
  }
  function run(...args: string[]) {
    const r = raw(...args);
    assert.equal(r.status, 0, `${args.join(" ")}\n${r.stdout}\n${r.stderr}\n${r.error ?? ""}`);
    return r.stdout;
  }
  function rejected(...args: string[]) {
    const r = raw(...args);
    assert.equal(r.error, undefined, `${args.join(" ")}: ${r.error}`);
    assert.notEqual(r.status, 0, `${args.join(" ")} unexpectedly succeeded\n${r.stdout}`);
  }
  function config(target: Target): Record<string, Entry> {
    const content = readFileSync(paths[target], "utf8");
    return target === "codex" ? parse(content).mcp_servers as Record<string, Entry>
      : JSON.parse(content).mcpServers;
  }
  function status(): Inventory {
    const serialized = run("memory-group", "status", "--json");
    assert.ok(!serialized.includes(JSON.stringify(home).slice(1, -1)), "status must not expose private config/database paths");
    assert.ok(!serialized.includes("foreign-command"), "status must not expose unknown launcher commands");
    const value = JSON.parse(serialized) as Inventory;
    assert.equal(value.schema_version, 1);
    return value;
  }
  function membership(group: string) {
    return status().groups.find(g => g.name === group)?.members
      .filter(m => m.state === "matching").map(m => m.agent).sort() ?? [];
  }
  function exportEntry(group?: string): Entry {
    const args = group ? ["memory-group", "export", group, "--target", third]
      : ["mcp-config", "--target", third, "--isolated"];
    const value = JSON.parse(run(...args));
    const name = group ? key(group) : "cortexdb";
    if (third === "deepseek-harness") {
      const config = value[0].insert[0].config;
      if (group) assert.equal(config.serverName, name);
      return config;
    }
    assert.ok(value.mcp_servers[name]);
    return value.mcp_servers[name];
  }
  const backups = (target: Target) => readdirSync(dirname(paths[target])).filter(n =>
    n.startsWith(target === "codex" ? "config.toml." : ".claude.json.") && n.endsWith(".bak")).sort();
  function cleanup() { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); }
  return { home, env, paths, raw, run, rejected, config, status, membership, exportEntry, backups, cleanup };
}

it("named group configuration preview/no-op is non-mutating; backups, overlap, leave, and ownership checks preserve unrelated registrations", { timeout: 120000 }, () => {
  const f = fixture();
  try {
    for (const target of ["codex", "claude-code"] as const) f.run("install", "--target", target, "--isolated");
    const path = f.paths["claude-code"];
    const initial = readFileSync(path, "utf8");
    const initialBackups = f.backups("claude-code");
    f.run("memory-group", "join", "alpha", "--target", "claude-code", "--dry-run");
    assert.equal(readFileSync(path, "utf8"), initial);
    assert.deepEqual(f.backups("claude-code"), initialBackups);
    assert.deepEqual(f.membership("alpha"), []);
    assert.equal(existsSync(join(f.home, ".cortexdb", "shared", "alpha", "memory.db")), false);
    f.run("memory-group", "join", "alpha", "--target", "codex");
    f.run("memory-group", "join", "alpha", "--target", "claude-code");
    f.run("memory-group", "join", "beta", "--target", "claude-code");
    const cfg = f.config("claude-code");
    assert.deepEqual(Object.keys(cfg).sort(), ["cortexdb", key("alpha"), key("beta"), "unrelated"].sort());
    assert.equal(cfg.unrelated.command, "untouched");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).fixture, true);
    assert.deepEqual(f.membership("alpha"), ["claude-code", "codex"]);
    assert.deepEqual(f.membership("beta"), ["claude-code"]);
    assert.ok(f.backups("claude-code").length >= initialBackups.length + 2);
    const saved = readFileSync(path, "utf8");
    const backups = f.backups("claude-code");
    f.run("memory-group", "join", "alpha", "--target", "claude-code");
    assert.equal(readFileSync(path, "utf8"), saved);
    assert.deepEqual(f.backups("claude-code"), backups);
    f.run("memory-group", "leave", "alpha", "--target", "claude-code", "--dry-run");
    assert.equal(readFileSync(path, "utf8"), saved);
    assert.deepEqual(f.backups("claude-code"), backups);
    for (const group of ["../bad", "con", "has space"]) {
      f.rejected("memory-group", "join", group, "--target", "claude-code");
      assert.equal(readFileSync(path, "utf8"), saved);
    }
    // A hostile/unknown launcher at our namespace must never be overwritten or deleted.
    const foreign = JSON.parse(saved);
    foreign.mcpServers[key("foreign")] = { command: "foreign-command", args: ["fixture-only"] };
    writeFileSync(path, JSON.stringify(foreign));
    const foreignBytes = readFileSync(path, "utf8");
    f.rejected("memory-group", "join", "foreign", "--target", "claude-code");
    f.rejected("memory-group", "leave", "foreign", "--target", "claude-code");
    assert.equal(readFileSync(path, "utf8"), foreignBytes);
    assert.deepEqual(f.backups("claude-code"), backups);
    f.run("memory-group", "leave", "alpha", "--target", "claude-code");
    assert.deepEqual(f.config("claude-code")[key("beta")], cfg[key("beta")]);
    assert.deepEqual(f.config("claude-code").cortexdb, cfg.cortexdb);
    assert.equal(f.config("claude-code")[key("alpha")], undefined);
    assert.deepEqual(f.membership("alpha"), ["codex"]);
    assert.deepEqual(f.membership("beta"), ["claude-code"]);
    const detached = readFileSync(path, "utf8");
    const detachedBackups = f.backups("claude-code");
    f.run("memory-group", "leave", "alpha", "--target", "claude-code");
    assert.equal(readFileSync(path, "utf8"), detached);
    assert.deepEqual(f.backups("claude-code"), detachedBackups);
  } finally { f.cleanup(); }
});

it("actual stdio MCP: private A/B/C and non-transitive alpha A+B, beta B+C; concurrent writes, replay, live correction, interruption and leave/reopen", { timeout: 150000 }, async () => {
  const f = fixture();
  const clients = new Set<Client>();
  async function start(entry: Entry, label: string) {
    assert.ok(entry.command && entry.args && entry.env?.CORTEXDB_PATH, label);
    const client = new Client({ name: "overlap-fixture-" + label, version: "1" });
    clients.add(client);
    await client.connect(new StdioClientTransport({
      command: entry.command, args: entry.args, env: { ...f.env, ...entry.env }, stderr: "ignore"
    }));
    const tools = (await client.listTools()).tools.map(t => t.name);
    assert.ok(tools.includes("memory_write") && tools.includes("memory_search"), label);
    const group = entry.env.CORTEXDB_AGENT_GROUP;
    assert.equal(client.getServerVersion()?.name, group ? key(group) : "cortexdb", label);
    if (group) {
      assert.equal(tools.length, 8, label + ": group profile should expose only canonical tools");
      assert.ok(tools.includes("memory_manage") && !tools.includes("memory_stats"), label);
    }
    return client;
  }
  async function close(client: Client) { await client.close(); clients.delete(client); }
  async function result(client: Client, name: string, args: Record<string, unknown>) {
    const r = await client.callTool({ name, arguments: args });
    return { error: Boolean(r.isError), body: JSON.parse((r.content as { text: string }[])[0].text) };
  }
  async function call(client: Client, name: string, args: Record<string, unknown>) {
    const r = await result(client, name, args);
    assert.equal(r.error, false, JSON.stringify(r.body));
    return r.body;
  }
  const topic = "overlap-fixture";
  const phrase = (suffix: string) => "synthetic overlap memory " + suffix;
  async function write(client: Client, suffix: string, extra: Record<string, unknown> = {}) {
    return call(client, "memory_write", { content: phrase(suffix), topic, ...extra });
  }
  async function search(client: Client): Promise<string[]> {
    const r = await call(client, "memory_search", { query: "synthetic overlap memory", topic, top_k: 30 });
    return r.ranked.map((x: { content: string }) => x.content).sort();
  }
  const equal = async (client: Client, suffixes: string[]) =>
    assert.deepEqual(await search(client), suffixes.map(phrase).sort());
  try {
    f.run("install", "--target", "codex", "--isolated");
    f.run("install", "--target", "claude-code", "--isolated");
    const priv = [f.config("codex").cortexdb, f.config("claude-code").cortexdb, f.exportEntry()];
    assert.equal(new Set(priv.map(e => e.env.CORTEXDB_PATH)).size, 3);
    const names = ["private-a", "private-b", "private-c"];
    for (const [i, entry] of priv.entries()) {
      const one = await start(entry, names[i]);
      await equal(one, []);
      await write(one, names[i]);
      await equal(one, [names[i]]);
      await close(one);
    }
    f.run("memory-group", "join", "alpha", "--target", "codex");
    f.run("memory-group", "join", "alpha", "--target", "claude-code");
    f.run("memory-group", "join", "beta", "--target", "claude-code");
    const a1 = f.config("codex")[key("alpha")], b1 = f.config("claude-code")[key("alpha")];
    const b2 = f.config("claude-code")[key("beta")], c2 = f.exportEntry("beta");
    assert.equal(a1.env.CORTEXDB_PATH, b1.env.CORTEXDB_PATH);
    assert.equal(b2.env.CORTEXDB_PATH, c2.env.CORTEXDB_PATH);
    assert.equal(new Set([...priv, a1, b2].map(e => e.env.CORTEXDB_PATH)).size, 5);
    assert.equal(f.config("codex")[key("beta")], undefined);
    assert.deepEqual(f.config("codex").cortexdb, priv[0]);
    assert.deepEqual(f.config("claude-code").cortexdb, priv[1]);
    assert.deepEqual(f.membership("alpha"), ["claude-code", "codex"]);
    const a = await start(a1, "a-alpha");
    const bAlpha = await start(b1, "b-alpha");
    const bBeta = await start(b2, "b-beta");
    const c = await start(c2, "c-beta");
    await Promise.all([a, bAlpha, bBeta, c].map(x => equal(x, [])));
    // Same request key in different databases must not collapse across groups.
    const firstKey = "shared-request-key";
    const seedAlpha = await write(a, "alpha-original", { request_id: firstKey });
    const seedBeta = await write(c, "beta-original", { request_id: firstKey });
    await equal(bAlpha, ["alpha-original"]);
    await equal(bBeta, ["beta-original"]);
    // Two independent stdio servers attached to the SAME group race the same request.
    const writes = await Promise.all([write(a, "alpha-once", { request_id: "alpha-once-key" }),
      write(bAlpha, "alpha-once", { request_id: "alpha-once-key" })]);
    assert.deepEqual(writes[0], writes[1], "same-key replay must return the exact result");
    await equal(a, ["alpha-original", "alpha-once"]);
    const corrected = { content: phrase("alpha-corrected"), topic, request_id: "alpha-correction", strict_replaces: true, replaces: [seedAlpha.id] };
    await new Promise(resolve => setTimeout(resolve, 5));
    const correction = await call(bAlpha, "memory_write", corrected);
    await equal(a, ["alpha-corrected", "alpha-once"]);
    await equal(bBeta, ["beta-original"]);
    const rejected = await result(a, "memory_write", { ...corrected, request_id: "stale-replacement", content: phrase("alpha-stale") });
    assert.equal(rejected.error, true);
    const conflict = await result(a, "memory_write", { ...corrected, content: phrase("alpha-other") });
    assert.equal(conflict.error, true);
    await equal(a, ["alpha-corrected", "alpha-once"]);
    // Closing one writer and opening the exact group registration preserves receipts.
    await close(bAlpha);
    const revived = await start(b1, "reopened-b-alpha");
    assert.deepEqual(await call(revived, "memory_write", corrected), correction);
    await equal(revived, ["alpha-corrected", "alpha-once"]);
    await new Promise(resolve => setTimeout(resolve, 5));
    await write(bBeta, "beta-corrected", { replaces: [seedBeta.id], strict_replaces: true, request_id: "beta-correction" });
    await equal(c, ["beta-corrected"]);
    await equal(a, ["alpha-corrected", "alpha-once"]);
    // Simultaneous short bursts into both groups must retain all committed facts
    // in their own store, even when the overlapping client reads/writes both.
    const burstA = Array.from({ length: 6 }, (_, i) => "alpha-burst-" + i);
    const burstB = Array.from({ length: 6 }, (_, i) => "beta-burst-" + i);
    await Promise.all([
      ...burstA.map((suffix, i) => write(i % 2 ? a : revived, suffix, { request_id: suffix })),
      ...burstB.map((suffix, i) => write(i % 2 ? bBeta : c, suffix, { request_id: suffix })),
    ]);
    const finalAlpha = ["alpha-corrected", "alpha-once", ...burstA];
    const finalBeta = ["beta-corrected", ...burstB];
    await equal(a, finalAlpha); await equal(revived, finalAlpha);
    await equal(bBeta, finalBeta); await equal(c, finalBeta);
    // Removal alters config only; an already-running port can still see its old group.
    const bPrivateBefore = f.config("claude-code").cortexdb;
    f.run("memory-group", "leave", "alpha", "--target", "claude-code");
    assert.equal(f.config("claude-code")[key("alpha")], undefined);
    assert.deepEqual(f.config("claude-code")[key("beta")], b2);
    assert.deepEqual(f.config("claude-code").cortexdb, bPrivateBefore);
    await equal(revived, finalAlpha);
    await close(revived); await close(bBeta); await close(c); await close(a);
    const bFresh = await start(f.config("claude-code").cortexdb, "fresh-b-private");
    const bBetaFresh = await start(f.config("claude-code")[key("beta")], "fresh-b-beta");
    await equal(bFresh, ["private-b"]);
    await equal(bBetaFresh, finalBeta);
    await close(bFresh); await close(bBetaFresh);
    const aFresh = await start(f.config("codex")[key("alpha")], "fresh-a-alpha");
    await equal(aFresh, finalAlpha);
    await close(aFresh);
    // All private data survives and remain unrelated, including C's manually exported launcher.
    for (const [i, entry] of priv.entries()) {
      const one = await start(entry, "fresh-" + names[i]);
      await equal(one, [names[i]]);
      await close(one);
    }
    for (const entry of [...priv, a1, b2]) assert.ok(existsSync(entry.env.CORTEXDB_PATH));
  } finally {
    await Promise.allSettled([...clients].map(client => client.close()));
    f.cleanup();
  }
});

it("managed group launch fails closed for inherited HTTP/tenancy settings, mismatched names and aliased DB/sidecar files", { timeout: 120000 }, (t) => {
  const f = fixture();
  try {
    f.run("install", "--target", "codex", "--isolated");
    f.run("memory-group", "join", "alpha", "--target", "codex");
    const entry = f.config("codex")[key("alpha")];
    const db = entry.env.CORTEXDB_PATH;
    assert.equal(entry.env.CORTEXDB_AGENT_GROUP, "alpha");
    assert.equal(existsSync(db), false);
    const privatePath = f.config("codex").cortexdb.env.CORTEXDB_PATH;
    mkdirSync(dirname(privatePath), { recursive: true });
    const bytes = Buffer.from("unchanged private database sentinel");
    writeFileSync(privatePath, bytes);
    const failLaunch = (override: Record<string, string> = {}) => {
      // Closed stdin prevents app host interaction; startup must reject promptly
      // and return a nonzero process status, not silently exit normally.
      const r = spawnSync(entry.command, entry.args, {
        cwd: f.home, encoding: "utf8", timeout: 15000,
        env: { ...f.env, ...entry.env, ...override }, input: ""
      });
      assert.equal(r.error, undefined, String(r.error));
      assert.notEqual(r.status, 0, "invalid managed launch succeeded: " + (r.stdout ?? "") + (r.stderr ?? ""));
      assert.deepEqual(readFileSync(privatePath), bytes);
    };
    failLaunch({ CORTEXDB_HTTP_PORT: "0" });
    assert.equal(existsSync(db), false);
    failLaunch({ CORTEXDB_TENANCY_FILE: join(f.home, "not-a-real-tenant-file.json") });
    assert.equal(existsSync(db), false);
    failLaunch({ CORTEXDB_AGENT_GROUP: "beta" });
    assert.equal(existsSync(db), false);
    failLaunch({ CORTEXDB_PATH: privatePath });
    assert.equal(existsSync(db), false);

    // Existing named-group files and sidecars may not alias any other file.
    mkdirSync(dirname(db), { recursive: true });
    const before = readFileSync(f.paths.codex, "utf8");
    const beforeBackups = f.backups("codex");
    linkSync(privatePath, db);
    try {
      failLaunch();
      f.rejected("memory-group", "join", "alpha", "--target", "codex");
      assert.equal(readFileSync(f.paths.codex, "utf8"), before);
      assert.deepEqual(f.backups("codex"), beforeBackups);
    } finally { unlinkSync(db); }
    assert.equal(existsSync(db), false);
    linkSync(privatePath, db + "-wal");
    try { failLaunch(); } finally { unlinkSync(db + "-wal"); }
    assert.equal(existsSync(db), false);

    // Creating symlinks may require privileges on Windows hosted CI.
    let linked = false;
    try {
      symlinkSync(privatePath, db, "file");
      linked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
      t.diagnostic("Windows symlink creation requires privileges; hardlink and environment guards still exercised.");
    }
    if (linked) {
      try {
        failLaunch();
        f.rejected("memory-group", "join", "alpha", "--target", "codex");
        assert.equal(readFileSync(f.paths.codex, "utf8"), before);
        assert.deepEqual(f.backups("codex"), beforeBackups);
      } finally { unlinkSync(db); }
    }
    assert.equal(existsSync(db), false);
    assert.deepEqual(readFileSync(privatePath), bytes);
  } finally { f.cleanup(); }
});

it("batch membership plans require an exact, current preview receipt and reject conflicting or invalid operations before any write", { timeout: 120000 }, () => {
  const f = fixture();
  try {
    f.run("install", "--target", "codex", "--isolated");
    f.run("install", "--target", "claude-code", "--isolated");
    const plan = join(f.home, "plan.json");
    const operations = [
      { action: "join", group: "alpha", target: "codex" },
      { action: "join", group: "alpha", target: "claude-code" },
      { action: "join", group: "beta", target: "claude-code" },
    ];
    const writePlan = (ops: unknown[]) => writeFileSync(plan, JSON.stringify({ schema_version: 1, operations: ops }));
    const preview = () => {
      const out = f.run("memory-group", "batch", "--plan", plan, "--dry-run");
      const receipt = /Preview receipt:\s*([a-f0-9]{64})/.exec(out)?.[1];
      assert.ok(receipt, out); return receipt;
    };
    const apply = (receipt: string) => f.run("memory-group", "batch", "--plan", plan, "--confirm", receipt);
    const snapshots = () => ["codex", "claude-code"].map(target => ({
      bytes: readFileSync(f.paths[target as Target], "utf8"), backups: f.backups(target as Target)
    }));
    writePlan(operations);
    const initial = snapshots();
    const oldReceipt = preview();
    assert.deepEqual(snapshots(), initial);
    // Inherited HOME may change even while CODEX_HOME/CLAUDE_CONFIG_DIR remain
    // fixed. The preview receipt must bind the actual new library locations.
    const otherHome = join(f.home, "different-home");
    mkdirSync(otherHome);
    const homeBefore = f.env.HOME, profileBefore = f.env.USERPROFILE;
    f.env.HOME = f.env.USERPROFILE = otherHome;
    try {
      f.rejected("memory-group", "batch", "--plan", plan, "--confirm", oldReceipt);
      assert.deepEqual(snapshots(), initial);
    } finally { f.env.HOME = homeBefore; f.env.USERPROFILE = profileBefore; }
    // An unrelated edit after preview invalidates the receipt; no partial application.
    const path = f.paths["claude-code"];
    const modified = JSON.parse(readFileSync(path, "utf8"));
    modified.edited_after_preview = true;
    writeFileSync(path, JSON.stringify(modified));
    const changed = snapshots();
    f.rejected("memory-group", "batch", "--plan", plan, "--confirm", oldReceipt);
    assert.deepEqual(snapshots(), changed);
    for (const invalid of [
      [...operations, { action: "leave", group: "alpha", target: "codex" }],
      [...operations, { action: "join", group: "../bad", target: "codex" }],
      [...operations, { action: "join", group: "beta", target: "hermes" }],
    ]) {
      writePlan(invalid);
      f.rejected("memory-group", "batch", "--plan", plan, "--dry-run");
      assert.deepEqual(snapshots(), changed);
    }
    writePlan(operations);
    const receipt = preview();
    assert.notEqual(receipt, oldReceipt);
    // Even when the second file is busy, the first profile is still untouched.
    const busy = f.paths["claude-code"]+".cortexdb-group.lock";
    writeFileSync(busy,"fixture");
    try {
      f.rejected("memory-group","batch","--plan",plan,"--confirm",receipt);
      assert.deepEqual(snapshots(),changed);
    } finally { unlinkSync(busy); }
    apply(receipt);
    assert.equal(f.backups("claude-code").length,changed[1].backups.length+1,"one backup for two edits");
    assert.equal(f.backups("codex").length,changed[0].backups.length+1);
    assert.deepEqual(f.membership("alpha"), ["claude-code", "codex"]);
    assert.deepEqual(f.membership("beta"), ["claude-code"]);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).edited_after_preview, true);
    const complete = snapshots();
    // Receipt from before a successful write is stale. Re-preview no-op and apply.
    f.rejected("memory-group", "batch", "--plan", plan, "--confirm", receipt);
    assert.deepEqual(snapshots(), complete);
    apply(preview());
    assert.deepEqual(snapshots(), complete);
    writePlan([{ action: "leave", group: "alpha", target: "claude-code" }]);
    apply(preview());
    assert.deepEqual(f.membership("alpha"), ["codex"]);
    assert.deepEqual(f.membership("beta"), ["claude-code"]);
  } finally { f.cleanup(); }
});

it("one Agent reads alpha, edits beta, and changes roles only on explicit instruction", { timeout: 120000 }, async () => {
  const f = fixture();
  const clients: Client[] = [];
  async function open(entry: Entry) {
    const client = new Client({ name:"access-fixture", version:"1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command:entry.command, args:entry.args, env:{...f.env, ...entry.env}, stderr:"ignore"
    }));
    return client;
  }
  try {
    const joinAlpha = ["memory-group", "join", "alpha", "--target", "claude-code"];
    f.run("memory-group","join","alpha","--target","codex");
    f.run(...joinAlpha,"--access","read-only");
    f.run("memory-group","join","beta","--target","claude-code");
    const initial = readFileSync(f.paths["claude-code"]);
    f.rejected(...joinAlpha);
    f.rejected(...joinAlpha,"--access","admin");
    f.rejected("memory-group","leave","alpha","--target","claude-code","--access","read-write");
    f.run(...joinAlpha,"--access","read-write","--dry-run");
    assert.deepEqual(readFileSync(f.paths["claude-code"]),initial);
    const readerEntry = f.config("claude-code")[key("alpha")];
    const beta = f.config("claude-code")[key("beta")];
    assert.equal(readerEntry.env.CORTEXDB_READ_ONLY,"1");
    assert.equal(beta.env.CORTEXDB_READ_ONLY,undefined);
    assert.equal(existsSync(readerEntry.env.CORTEXDB_PATH),false);
    const member = f.status().groups.find(g=>g.name==="alpha")?.members.find(m=>m.agent==="claude-code");
    assert.deepEqual(member,{agent:"claude-code",state:"matching",access:"read-only"});
    const writer = await open(f.config("codex")[key("alpha")]);
    const save = (client:Client,content:string)=>client.callTool({name:"memory_write",arguments:{content,topic:"access-test"}});
    assert.ok(!(await save(writer,"alpha shared result")).isError);
    const reader = await open(readerEntry);
    const other = await open(beta);
    const tools = (await reader.listTools()).tools;
    assert.equal(tools.length,5);
    assert.ok(tools.every(tool=>tool.description?.includes('project "alpha"') && /read-only/i.test(tool.description)));
    const schema=tools.find(t=>t.name==="memory_manage")!.inputSchema.properties!.op as {enum:string[]};
    assert.ok(schema.enum.includes("stats") && !schema.enum.includes("erase") && !schema.enum.includes("rollback"));
    for (const [name,args] of [
      ["memory_write",{content:"unexpected"}],["memory_record",{content:"unexpected"}],
      ["memory_manage",{op:"erase",confirm:true}],["memory_rollback",{commit_id:1}],
      ["memory_manage",{op:"import-docs",path:"."}],["memory_feedback",{}],["memory_link",{}]
    ] as const) {
      const rejected=await reader.callTool({name,arguments:args});
      assert.ok(rejected.isError,name);
      assert.match(JSON.stringify(rejected.content),/read-only/);
    }
    const search=async (client:Client)=>JSON.stringify((await client.callTool({name:"memory_search",arguments:{query:"shared result",topic:"access-test"}})).content);
    assert.match(await search(reader),/alpha shared result/);
    assert.ok(!(await save(other,"beta shared result")).isError);
    assert.doesNotMatch(await search(reader),/beta shared result/);
    assert.doesNotMatch(await search(other),/alpha shared result/);
    // A new reader observes subsequent commits without reconnecting.
    assert.ok(!(await save(writer,"alpha shared result two")).isError);
    assert.match(await search(reader),/alpha shared result two/);
    f.run(...joinAlpha,"--access","read-write");
    assert.ok((await save(reader,"old connection still read only")).isError);
    const reopened=await open(f.config("claude-code")[key("alpha")]);
    assert.ok(!(await save(reopened,"new connection can write")).isError);
    assert.deepEqual(f.config("claude-code")[key("beta")],beta);
    f.run("memory-group","join","alpha","--target","codex","--access","read-only");
    assert.equal(f.config("codex")[key("alpha")].env.CORTEXDB_READ_ONLY,"1");
    assert.ok(readFileSync(f.paths.codex,"utf8").includes("# preserve unrelated comment"));
    f.run("memory-group","leave","alpha","--target","codex");
    assert.equal(f.config("codex")[key("alpha")],undefined);
    assert.ok(existsSync(readerEntry.env.CORTEXDB_PATH));
  } finally {
    await Promise.all(clients.map(c=>c.close().catch(()=>{})));
    f.cleanup();
  }
});

it("MiniMax ↔ DeepSeek ↔ Codex share real memory by direct group and session; independent WorkBuddy and Kimi profiles", {timeout:120000}, async()=>{
  const f=fixture(),clients:Client[]=[];
  try{
    f.env.KIMI_SHARE_DIR=join(f.home,"kimi-data");
    for(const dir of [join(f.home,".workbuddy"),f.env.KIMI_SHARE_DIR]){
      mkdirSync(dir,{recursive:true});writeFileSync(join(dir,"mcp.json"),'{"unrelated":true,"mcpServers":{}}');
    }
    for(const target of ["workbuddy","kimi-code"]){
      f.run("install","--target",target,"--isolated");
      f.run("memory-group","join","pilot","--target",target,"--access","read-only");
    }
    assert.deepEqual(f.membership("pilot"),["kimi-code","workbuddy"]);
    for(const dir of [join(f.home,".workbuddy"),f.env.KIMI_SHARE_DIR]){
      const config=JSON.parse(readFileSync(join(dir,"mcp.json"),"utf8"));
      assert.equal(config.unrelated,true);
      assert.equal(config.mcpServers[key("pilot")].env.CORTEXDB_READ_ONLY,"1");
      assert.ok(config.mcpServers.cortexdb);
    }
    const fragment=(target:string,group:string,read=false)=>{
      const config=JSON.parse(f.run("memory-group","export",group,"--target",target,...(read?["--access","read-only"]:[])));
      return (config.mcpServers??config.mcp.servers)[key(group)] as Entry;
    };
    for(const target of ["pi","minimax-code","zcode","codebuddy","qoder","antigravity","mcp-json"]){
      const group=fragment(target,"pilot",true);
      assert.equal(group.env.CORTEXDB_READ_ONLY,"1");
      assert.equal(group.env.CORTEXDB_AGENT_GROUP,"pilot");
      const config=JSON.parse(f.run("mcp-config","--target",target,"--isolated"));
      assert.ok((config.mcpServers??config.mcp.servers).cortexdb.env.CORTEXDB_PATH.endsWith(join(target,"memory.db")));
    }
    if(!existsSync(compiledServer))return;
    async function open(entry:Entry,label:string){
      const client=new Client({name:label,version:"1"});
      clients.push(client);
      await client.connect(new StdioClientTransport({command:entry.command,args:entry.args,env:{...f.env,...entry.env},stderr:"ignore"}));
      return client;
    }
    const write=async(client:Client,content:string,session_id:string)=>{
      const response=await client.callTool({name:"memory_write",arguments:{content,session_id}});
      assert.ok(!response.isError,JSON.stringify(response.content));
    };
    const read=async(client:Client,session_id:string)=>{
      const r=await client.callTool({name:"memory_search",arguments:{query:"shared studio concept",session_id,top_k:10}});
      assert.ok(!r.isError);return JSON.stringify(r.content);
    };
    const alpha="atelier",beta="build";
    f.run("memory-group","join",beta,"--target","codex");
    const mcode=await open(fragment("minimax-code",alpha),"minimax-code");
    const d1=await open(f.exportEntry(alpha),"deepseek-harness");
    const d2=await open(f.exportEntry(beta),"deepseek-harness");
    const codex=await open(f.config("codex")[key(beta)],"codex");
    await write(mcode,"shared studio concept monsoon","case-1");
    await write(mcode,"shared studio concept separate","case-2");
    assert.match(await read(d1,"case-1"),/monsoon/);
    assert.doesNotMatch(await read(d1,"case-1"),/separate/);
    await write(d2,"shared studio concept volcano","case-1");
    assert.match(await read(codex,"case-1"),/volcano/);
    assert.doesNotMatch(await read(codex,"case-1"),/monsoon/);
    assert.doesNotMatch(await read(mcode,"case-1"),/volcano/);
    const {MemoryService}=await import("../src/storage/service.js");
    const {runStudio}=await import("../app/lib/studio-library.js");
    const db=new MemoryService({dbPath:fragment("minimax-code",alpha).env.CORTEXDB_PATH});
    try{
      assert.match(JSON.stringify(runStudio(db,{action:"read",id:"case-1"})),/monsoon/);
      runStudio(db,{action:"append",id:"case-1",request:"11111111-1111-4111-8111-111111111111",lines:[{author:"me",text:"shared studio concept rainbow"}]});
      assert.match(await read(d1,"case-1"),/rainbow/);
      assert.doesNotMatch(await read(codex,"case-1"),/rainbow/);
    }finally{db.close();}
  }finally{
    await Promise.allSettled(clients.map(c=>c.close()));f.cleanup();
  }
});
