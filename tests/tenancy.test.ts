import Database from "better-sqlite3";
import { setTimeout as delay } from "node:timers/promises";
import { CortexClient } from "../src/sdk/client.js";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport as ModernStdioTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { startHttpTransport } from "../src/mcp/http.js";
import { loadTenancy, TenantAccess, type ProjectRole } from "../src/mcp/tenancy.js";

function credential(role: ProjectRole) {
  const token = randomBytes(32).toString("base64url");
  return { token, config: { role, sha256: createHash("sha256").update(token).digest("hex") } };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-scopes-"));
  const file = join(dir, "tenancy.json");
  const root = join(dir, "stores");
  const writer = credential("writer");
  const reader = credential("reader");
  const admin = credential("admin");
  const otherProject = credential("admin");
  const otherTenant = credential("admin");
  const config = {
    root: "./stores",
    auditLog: "./audit.jsonl",
    projects: [
      { tenant: "north", project: "search", tokens: [writer.config, reader.config, admin.config] },
      { tenant: "north", project: "web", tokens: [otherProject.config] },
      { tenant: "south", project: "search", tokens: [otherTenant.config] },
    ],
  };
  writeFileSync(file, JSON.stringify(config));
  return { dir, file, root, config, writer, reader, admin, otherProject, otherTenant,
    remove: () => rmSync(dir, { recursive: true, force: true }) };
}

async function launch(t: TestContext, args: string[], file: string, ready: RegExp) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("CORTEXDB_")));
  const child = spawn(process.execPath, ["dist/cli.js", ...args], {
    env: { ...env, NODE_ENV: "test", CORTEXDB_TENANCY_FILE: file, CORTEXDB_HTTP_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let output = "";
  return new Promise<string>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`Timed out waiting for ${args[0]}: ${output}`)), 15_000);
    child.once("error", (error) => { clearTimeout(deadline); reject(error); });
    child.once("close", () => { clearTimeout(deadline); reject(new Error(`${args[0]} exited: ${output}`)); });
    const onOutput = (chunk: Buffer) => {
      output += chunk.toString();
      const match = ready.exec(output);
      if (match) {
        clearTimeout(deadline);
        resolve(match[1]);
      }
    };
    child.stdout.on("data", onOutput);
    child.stderr.on("data", onOutput);
  });
}

test("CLI REST and MCP share a project and enforce tenant, project, role and session boundaries", { timeout: 35_000 }, async (t) => {
  const f = fixture(t);
  const rest = await launch(t, ["serve", "--port", "0"], f.file, /(http:\/\/127\.0\.0\.1:\d+)/);
  const mcp = await launch(t, ["mcp"], f.file, /(http:\/\/127\.0\.0\.1:\d+\/mcp)/);
  const scope = { tenant: "north", project: "search" };
  const pinned = new CortexClient({ url: mcp, scope, token: f.writer.token });
  await pinned.initialize();
  await pinned.close();
  for (const token of [f.otherProject.token, f.otherTenant.token]) {
    await assert.rejects(new CortexClient({ url: mcp, scope, token }).initialize(), /403/);
  }
  assert.throws(() => new CortexClient({ url: mcp, scope }), /Project scope/);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    f.remove();
  });
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });
  const post = async (route: string, body: object, token?: string, scope: Record<string, string> = {}, status = 200) => {
    const response = await fetch(`${rest}/v1/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? auth(token) : {}), ...scope },
      body: JSON.stringify(body),
    });
    const payload = await response.text();
    assert.equal(response.status, status, `${route}: ${payload}`);
    return payload ? JSON.parse(payload).result : undefined;
  };
  const connect = async (token: string) => {
    const client = new Client({ name: "tenancy-test", version: "1.0.0" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(mcp), { requestInit: { headers: auth(token) } });
    await client.connect(transport);
    return { client, transport };
  };

  assert.equal((await fetch(`${rest}/health`)).status, 200);
  assert.equal((await fetch(mcp)).status, 401);
  await post("manage", { op: "stats" }, undefined, {}, 401);
  await post("manage", { op: "stats" }, randomBytes(32).toString("base64url"), {}, 401);
  await post("write", { content: "Denied", role: "admin" }, f.reader.token, {}, 403);
  await post("write", { content: "Denied", is_guardrail: true }, f.writer.token, {}, 403);
  await post("write", { content: "Denied", memory_type: "CONSTRAINT" }, f.writer.token, {}, 403);
  for (const op of ["erase", "rollback", "archive"]) await post("manage", { op }, f.writer.token, {}, 403);
  for (const op of ["import-docs", "import-git"]) await post("manage", { op }, f.admin.token, {}, 403);
  await post("manage", { op: "stats" }, f.otherProject.token, { "x-cortexdb-project": "search" }, 403);
  assert.equal(existsSync(f.root), false);

  const content = "The zircon observatory uses a copper telescope.";
  const written = await post("write", { content, request_id: "same", tenant: "south", project: "web" }, f.writer.token, {
    "x-cortexdb-tenant": "north", "x-cortexdb-project": "search",
  });
  assert.equal(written.content, content);
  assert.ok(await post("write", { content: "Never disclose the north telescope coordinates.", is_guardrail: true }, f.admin.token));
  const sameProject = await post("search", { query: "zircon observatory telescope" }, f.reader.token);
  assert.ok(JSON.stringify(sameProject).includes(content));
  for (const { token } of [f.otherProject, f.otherTenant]) {
    const search = await post("search", { query: "zircon observatory telescope" }, token);
    assert.ok(!JSON.stringify(search).includes(content));
    assert.deepEqual((await post("history", { commits: true }, token)).commits, []);
  }

  const writer = await connect(f.writer.token);
  const reader = await connect(f.reader.token);
  const other = await connect(f.otherTenant.token);
  const tools = (await reader.client.listTools()).tools;
  assert.ok(tools.some(({ name }) => name === "memory_search"));
  assert.ok(!tools.some(({ name }) => name === "memory_write" || name === "memory_rollback"));
  for (const name of ["memory_write", "memory_upsert", "memory_rollback"]) {
    const denied = await reader.client.callTool({ name, arguments: { content, commit_id: 1 } });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /Project role does not permit/);
  }
  const directory = { op: "entity_save", revision: 0, entities: [{ id: "north", aliases: ["privateZirconAlias"] }] };
  await post("manage", directory, f.writer.token, {}, 403);
  assert.equal((await post("manage", directory, f.admin.token)).revision, 1);
  const list = { name: "memory_manage", arguments: { op: "entity_list" } };
  assert.match(JSON.stringify((await reader.client.callTool(list)).content), /privateZirconAlias/);
  assert.doesNotMatch(JSON.stringify((await other.client.callTool(list)).content), /privateZirconAlias/);
  assert.deepEqual((await post("manage", list.arguments, f.otherProject.token)).entities, []);
  const sessionId = writer.transport.sessionId;
  assert.ok(sessionId);
  for (const token of [f.reader.token, f.otherTenant.token]) {
    const rejected: Response = await fetch(mcp, {
      method: "DELETE",
      headers: { ...auth(token), "mcp-session-id": sessionId },
    });
    assert.equal(rejected.status, 404);
  }
  assert.equal((await fetch(mcp, {
    headers: { ...auth(f.writer.token), "x-cortexdb-tenant": "south" },
  })).status, 403);
  const searchTool = { name: "memory_search", arguments: { query: "zircon observatory telescope" } };
  assert.ok(JSON.stringify((await reader.client.callTool(searchTool)).content).includes(content));
  assert.ok(!JSON.stringify((await other.client.callTool(searchTool)).content).includes(content));

  // Reuse the idempotency key across tenants, then read through REST's already opened connection.
  const otherContent = "The southern observatory uses a sapphire telescope.";
  const otherWrite = await other.client.callTool({
    name: "memory_write", arguments: { content: otherContent, request_id: "same" },
  });
  assert.ok(!otherWrite.isError, JSON.stringify(otherWrite.content));
  const southernResults = await post("search", { query: "southern observatory sapphire telescope" }, f.otherTenant.token);
  assert.ok(JSON.stringify(southernResults).includes(otherContent));
  assert.ok(!JSON.stringify(await post("search", { query: "southern observatory sapphire telescope" }, f.reader.token)).includes(otherContent));
  assert.equal((await post("manage", { op: "archive", id: written.id }, f.otherTenant.token)).archived, 0);
  assert.equal((await post("manage", { op: "archive", id: written.id }, f.admin.token)).archived, 1);
  assert.ok(JSON.stringify(await post("search", { query: "southern observatory sapphire telescope" }, f.otherTenant.token)).includes(otherContent));
  assert.ok(existsSync(join(f.root, "tenant-north", "project-search", "memory.db")));
  assert.ok(existsSync(join(f.root, "tenant-north", "project-web", "memory.db")));
  assert.ok(existsSync(join(f.root, "tenant-south", "project-search", "memory.db")));

  const auditText = readFileSync(join(f.dir, f.config.auditLog), "utf8");
  assert.ok(!auditText.includes(content) && !auditText.includes(otherContent));
  assert.ok(!auditText.includes(f.writer.token) && !auditText.includes(f.writer.config.sha256));
  const events = auditText.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(events.some(event => event.operation === "entity_save" && event.stage === "returned"));
  assert.doesNotMatch(auditText, /privateZirconAlias/);
  const restWrite = events.find((event) =>
    event.transport === "rest" && event.operation === "memory_write" && event.stage === "started");
  assert.ok(restWrite);
  assert.equal(restWrite.tenant, "north");
  assert.equal(restWrite.project, "search");
  assert.equal(restWrite.role, "writer");
  assert.equal(restWrite.commit, undefined);
  assert.deepEqual(events.find((event) => event.request_id === restWrite.request_id && event.stage === "returned").commit, written.commit);
  assert.ok(written.commit);
  assert.ok(events.filter(event => event.stage !== "returned").every(event => !event.commit));
  assert.ok(events.some((event) => event.request_id === restWrite.request_id && event.stage === "returned"));
  assert.ok(events.some((event) =>
    event.tenant === "south" && event.transport === "mcp" && event.operation === "memory_write" && event.stage === "returned"));
  assert.ok(events.some((event) =>
    event.role === "reader" && event.transport === "mcp" && event.operation === "rollback" && event.stage === "denied"));
  assert.ok(events.some((event) => event.operation === "write_constraint" && event.role === "writer" && event.stage === "denied"));
  assert.ok(!events.some((event) => event.operation === "memory_search"));
});

test("an unavailable opted-in audit log stops project mutations before opening the store", async (t) => {
  const f = fixture(t);
  t.after(f.remove);
  mkdirSync(join(f.dir, f.config.auditLog));
  const tenancy = new TenantAccess(f.file, {});
  t.after(() => tenancy.close());
  const grant = tenancy.authenticate({ authorization: `Bearer ${f.writer.token}` })!;
  await assert.rejects(tenancy.runTool(grant, "rest", "memory_write", {}, () => tenancy.service(grant)), /audit log unavailable/);
  assert.equal(existsSync(f.root), false);
});

test("the compiled MCP HTTP CLI serves stateless discovery, writes and isolated tool calls", { timeout: 20_000 }, async (t) => {
  const f = fixture(t);
  const endpoint = await launch(t, ["mcp"], f.file, /(http:\/\/127\.0\.0\.1:\d+\/mcp)/);
  const clients: ModernClient[] = [];
  t.after(async () => { await Promise.all(clients.map((client) => client.close())); f.remove(); });
  const revision = "2026-07-28";
  const connect = async (token: string) => {
    const client = new ModernClient({ name: "modern-test", version: "1" }, { versionNegotiation: { mode: { pin: revision } } });
    clients.push(client);
    const transport = new ModernTransport(new URL(endpoint), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    await client.connect(transport);
    assert.equal(client.getNegotiatedProtocolVersion(), revision);
    assert.equal(transport.sessionId, undefined);
    return client;
  };

  const writer = await connect(f.writer.token);
  const reader = await connect(f.reader.token);
  const other = await connect(f.otherTenant.token);
  assert.ok((await writer.listTools()).tools.some(({ name }) => name === "memory_write"));
  assert.ok(!(await reader.listTools()).tools.some(({ name }) => name === "memory_write"));
  const content = "The modern endpoint stores a jade telescope.";
  const write = { name: "memory_upsert", arguments: { content } };
  assert.match(JSON.stringify(await reader.callTool(write)), /Project role does not permit/);
  assert.match(JSON.stringify(await writer.callTool(write)), /jade telescope/);
  const read = { name: "memory_search", arguments: { query: "jade telescope" } };
  assert.match(JSON.stringify(await reader.callTool(read)), /jade telescope/);
  assert.doesNotMatch(JSON.stringify(await other.callTool(read)), /The modern endpoint stores a jade telescope/);

  const probe = (options: { version?: string; authorization?: string; origin?: string } = {}) => {
    const version = options.version ?? revision;
    return fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-method": "server/discover", "mcp-protocol-version": version,
        ...(options.authorization ? { authorization: options.authorization } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "server/discover",
        params: { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } },
      }),
    });
  };
  assert.equal((await probe()).status, 401);
  const authorization = `Bearer ${f.reader.token}`;
  assert.equal((await probe({ authorization, origin: "https://untrusted.example" })).status, 403);
  const unavailable = await probe({ authorization, version: "2099-01-01" });
  assert.equal(unavailable.status, 400);
  const refused = await unavailable.json();
  assert.equal(refused.error.code, -32022);
  assert.ok(refused.error.data.supported.includes(revision));
});

test("the compiled stdio CLI serves a pinned modern SDK client", { timeout: 15_000 }, async (t) => {
  const f = fixture(t);
  t.after(f.remove);
  const revision = "2026-07-28";
  const client = new ModernClient({ name: "stdio-test", version: "1" }, { versionNegotiation: { mode: { pin: revision } } });
  const transport = new ModernStdioTransport({
    command: process.execPath, args: ["dist/cli.js", "mcp", "--db", join(f.dir, "stdio.db")], env: getDefaultEnvironment(),
  });
  try {
    await client.connect(transport);
    assert.equal(client.getNegotiatedProtocolVersion(), revision);
    assert.ok((await client.listTools()).tools.some(({ name }) => name === "memory_search"));
    const stats = await client.callTool({ name: "memory_manage", arguments: { op: "stats" } });
    assert.doesNotMatch(JSON.stringify(stats), /"isError":true/);
  } finally {
    await client.close();
  }
});

test("MCP HTTP charges scoped credentials independently and allows an exhausted owner to close its session", async (t) => {
  const f = fixture(t);
  const tenancy = new TenantAccess(f.file, {});
  const running = await startHttpTransport(() => new Server({ name: "test", version: "1" }), {
    port: 0, tenancy, rateLimit: { requestsPerWindow: 1, windowMs: 60_000 },
  });
  t.after(async () => { await running.close(); await tenancy.close(); f.remove(); });
  const endpoint = `http://127.0.0.1:${running.port}${running.path}`;
  const headers = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  const initialize = (token: string) => fetch(endpoint, {
    method: "POST", headers: headers(token),
    body: JSON.stringify({
      jsonrpc: "2.0", method: "initialize", id: 1,
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });
  const first = await initialize(f.writer.token);
  assert.equal(first.status, 200);
  const sessionId = first.headers.get("mcp-session-id");
  assert.ok(sessionId);
  await first.text();
  const denied = await initialize(f.writer.token);
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get("retry-after")) > 0);
  await denied.text();
  const second = await initialize(f.reader.token);
  assert.equal(second.status, 200);
  await second.text();
  const closed = await fetch(endpoint, {
    method: "DELETE", headers: { ...headers(f.writer.token), "mcp-session-id": sessionId },
  });
  assert.equal(closed.status, 200);
  await closed.text();
});

test("tenancy configuration fails closed for duplicate credentials, unsafe IDs and legacy overrides", (t) => {
  const f = fixture(t);
  t.after(f.remove);
  assert.throws(() => loadTenancy({ CORTEXDB_TENANCY_FILE: f.file, CORTEXDB_HTTP_TOKEN: "legacy" }), /remove legacy/);
  assert.throws(() => loadTenancy({ CORTEXDB_TENANCY_FILE: f.file, CORTEXDB_ENCRYPT: "1" }), /pre-provisioned/);
  f.config.projects[1].tokens[0] = f.writer.config;
  writeFileSync(f.file, JSON.stringify(f.config));
  assert.throws(() => new TenantAccess(f.file, {}), /Duplicate tenancy token digest/);
  f.config.projects[1].project = "../search";
  writeFileSync(f.file, JSON.stringify(f.config));
  assert.throws(() => new TenantAccess(f.file, {}), /valid tenant and project/);
});

test("project storage refuses files hard-linked to another project", async (t) => {
  const f = fixture(t);
  const tenancy = new TenantAccess(f.file, {});
  t.after(async () => { await tenancy.close(); f.remove(); });
  const writer = tenancy.authenticate({ authorization: `Bearer ${f.writer.token}` })!;
  await tenancy.service(writer);
  const otherDir = join(f.root, "tenant-north", "project-web");
  mkdirSync(otherDir);
  linkSync(join(f.root, "tenant-north", "project-search", "memory.db"), join(otherDir, "memory.db"));
  const other = tenancy.authenticate({ authorization: `Bearer ${f.otherProject.token}` })!;
  await assert.rejects(tenancy.service(other), /Invalid project database file/);
});

test("project-init provisions shared REST and MCP services with review enforced", { timeout: 35000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-project-init-"));
  const root = join(dir, "private");
  const file = join(root, "tenancy.json");
  execFileSync(process.execPath, ["dist/cli.js", "project-init", "--dir", root,
    "--tenant", "demo", "--project", "notes", "--require-review"]);
  const rest = await launch(t, ["serve", "--port", "0"], file, /(http:\/\/127\.0\.0\.1:\d+)/);
  const mcp = await launch(t, ["mcp"], file, /(http:\/\/127\.0\.0\.1:\d+\/mcp)/);
  const auth = (role: string) => ({
    authorization: "Bearer " + readFileSync(join(root, role + ".token"), "utf8").trim(),
  });
  const content = "Quartz observatory uses a sapphire lens";
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [role, status] of [["reader", 403], ["writer", 403], ["admin", 200]] as const) {
    const response = await fetch(rest + "/v1/write", {
      method: "POST", headers: { ...auth(role), "content-type": "application/json" },
      body: JSON.stringify({ content }),
    });
    assert.equal(response.status, status);
    await response.text();
  }
  const client = new Client({ name: "service-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcp), {
      requestInit: { headers: auth("reader") },
    }));
    const result = await client.callTool({ name: "memory_search", arguments: { query: "Quartz observatory" } });
    assert.ok(!result.isError && JSON.stringify(result.content).includes(content));
    assert.ok(existsSync(join(root, "projects", "tenant-demo", "project-notes", "memory.db")));
    assert.match(readFileSync(join(root, "audit.jsonl"), "utf8"), /"stage":"returned"/);
    const manage = (...args: string[]) => execFileSync(process.execPath, ["dist/cli.js", "project-token",
      "--dir", root, "--tenant", "demo", "--project", "notes", ...args], { encoding: "utf8" });
    const entries = JSON.parse(manage("list")) as { actor: string; role: string }[];
    const reader = entries.find(entry => entry.role === "reader")!;
    const request = async (headers: Record<string, string>) => {
      const response = await fetch(rest + "/v1/manage", {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ op: "stats" }),
      });
      await response.text();
      return response.status;
    };
    const issued = JSON.parse(manage("issue", "--role", "writer")).issued;
    assert.ok((await client.listTools()).tools.length);
    const fresh = { authorization: "Bearer " + readFileSync(issued.file, "utf8").trim() };
    assert.equal(await request(fresh), 200);
    manage("revoke", "--actor", issued.actor);
    assert.equal(await request(fresh), 401);
    const rotation = manage("rotate", "--actor", reader.actor);
    const replacement = JSON.parse(rotation).issued;
    const token = readFileSync(replacement.file, "utf8").trim();
    assert.ok(!rotation.includes(token) && !readFileSync(file, "utf8").includes(token));
    assert.equal(await request(auth("reader")), 401);
    assert.equal(await request({ authorization: "Bearer " + token }), 200);
    assert.equal((await fetch(mcp, { headers: auth("reader") })).status, 401);
    await assert.rejects(client.listTools());
    assert.equal(await request(auth("admin")), 200);
  } finally {
    await client.close();
  }
});

test("a failed capture submission can resume with the right project writer and same checkpoint", { timeout: 35000 }, async t => {
  const f = fixture(t);
  const rest = await launch(t, ["serve", "--port", "0"], f.file, /(http:\/\/127\.0\.0\.1:\d+)/);
  t.after(f.remove);
  const token = join(f.dir, "client.token");
  const state = join(f.dir, "watch.db");
  const source = join(f.dir, "architecture.md");
  writeFileSync(source, "The index uses SQLite.");
  const submit = () => execFileSync(process.execPath, ["dist/cli.js", "capture-watch", source, "--once",
    "--state", state, "--queue", "--rest", rest, "--tenant", "north", "--project", "search",
    "--token-file", token], { encoding: "utf8", stdio: "pipe" });
  for (const credential of [f.otherTenant, f.reader]) {
    writeFileSync(token, credential.token);
    assert.throws(submit, /HTTP 403/);
  }
  writeFileSync(token, f.writer.token);
  assert.equal(JSON.parse(submit()).review.created, 1);
  assert.equal(JSON.parse(submit()).review.submitted, 0);
  const response = await fetch(rest + "/v1/manage", {
    method: "POST", headers: { authorization: "Bearer " + f.admin.token, "content-type": "application/json" },
    body: JSON.stringify({ op: "candidate_list" }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /SQLite/);
});

test("a cold project opens without a writer and schema lock backoff respects cancellation", async t => {
  const f = fixture(t);
  const dbPath = join(f.root, "tenant-north", "project-search", "memory.db");
  const access = () => new TenantAccess(f.file, { NODE_ENV: "test", CORTEXDB_NEURAL: "0" });
  const headers = { authorization: "Bearer " + f.writer.token };
  const init = access();
  await init.service(init.authenticate(headers)!);
  await init.close();
  const locker = new Database(dbPath, { fileMustExist: true });
  const current = access(), migration = access();
  t.after(async () => {
    locker.close();
    await current.close();
    await migration.close();
    f.remove();
  });
  locker.exec("BEGIN IMMEDIATE");
  const service = await current.service(current.authenticate(headers)!);
  assert.equal(service.store.db.pragma("busy_timeout", { simple: true }), 10000);
  locker.exec("ROLLBACK");
  await current.close();

  locker.exec("DROP INDEX idx_studio_activity");
  locker.exec("BEGIN IMMEDIATE");
  const grant = migration.authenticate(headers)!;
  const abort = new AbortController();
  const cancel = migration.service(grant, abort.signal);
  const keep = migration.service(grant);
  abort.abort();
  await assert.rejects(cancel, { name: "AbortError" });
  await delay(25);
  locker.exec("ROLLBACK");
  await keep;
  assert.ok(locker.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_studio_activity'").get());
});
