import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function connect(dir: string, readOnly: boolean) {
  const client = new Client({ name: "contract-fixture", version: "1" });
  const args = process.env.CORTEXDB_MCP_TEST_DIST === "1"
    ? [fileURLToPath(new URL("../dist/mcp/server.js", import.meta.url))]
    : ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))];
  const transport = new StdioClientTransport({
    command: process.execPath, args,
    env: { HOME: dir, USERPROFILE: dir, CORTEXDB_PATH: join(dir, "fixture.db"), CORTEXDB_READ_ONLY: readOnly ? "1" : "0", CORTEXDB_NEURAL: "0" },
    stderr: "ignore",
  });
  return { client, ready: client.connect(transport) };
}

async function call(client: Client, name: string, arguments_: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: arguments_ });
  const content = result.content as { type: string; text: string }[];
  return { error: result.isError === true, body: JSON.parse(content[0]!.text) };
}

it("stdio rejects malformed write fields before storing a fact and keeps the connection usable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-contract-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    await client.listTools();
    const seeded = await call(client, "memory_write", { content: "synthetic ordinary fact", is_guardrail: false });
    assert.equal(seeded.error, false);
    const before = await call(client, "memory_stats", {});
    assert.equal(before.error, false);
    const bad = [
      ["memory_write", { content: "invalid guardrail", is_guardrail: "false" }, "is_guardrail"],
      ["memory_upsert", { content: { wrong: "shape" } }, "content"],
      ["memory_record", { content: "invalid replacement", replaces: seeded.body.id }, "replaces"],
      ["memory_write", { content: "invalid link", links: [{ to: seeded.body.id, kind: null }] }, "links"],
      ["memory_write", { content: "invalid request", request_id: { wrong: true } }, "request_id"],
      ["memory_write", { content: "invalid enum", memory_type: "BOGUS" }, "memory_type"],
      ["memory_upsert", { content: "invalid inherited enum", memory_type: "constructor" }, "memory_type"],
      ["memory_record", { content: "invalid inherited profile", memory_type: "__proto__" }, "memory_type"],
    ] as const;
    const observed = [];
    for (const [name, args, field] of bad) {
      const failed = await call(client, name, args);
      observed.push({ field, error: failed.error, message: failed.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), bad.map(() => true), JSON.stringify(observed));
    for (const x of observed) assert.match(String(x.message), new RegExp(x.field));
    assert.deepEqual((await call(client, "memory_stats", {})).body, before.body);
    const found = await call(client, "memory_search", { query: "synthetic ordinary fact", top_k: 30 });
    assert.equal(found.error, false);
    assert.deepEqual(found.body.ranked.map((x: { content: string }) => x.content), ["synthetic ordinary fact"]);
    for (const type of ["WORKING", "EPISODIC", "SEMANTIC", "PROCEDURAL", "CONSTRAINT", "PORTRAIT"]) {
      const valid = await call(client, "memory_write", { content: "synthetic explicit type " + type, memory_type: type });
      assert.equal(valid.error, false, type);
      assert.equal(valid.body.memory_type, type);
    }
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("stdio read-only aliases advertised for statistics and graph inspection actually return data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-contract-ro-"));
  const writer = connect(dir, false);
  let reader: ReturnType<typeof connect> | undefined;
  try {
    await writer.ready;
    const seeded = await call(writer.client, "memory_write", { content: "synthetic graph fixture" });
    assert.equal(seeded.error, false);
    reader = connect(dir, true);
    await reader.ready;
    const names = (await reader.client.listTools()).tools.map(x => x.name);
    const requests = [
      ["memory_stats", {}],
      ["memory_conflicts", {}],
      ["memory_related", { id: seeded.body.id }],
      ["memory_rollback_preview", { commit_id: seeded.body.commit.id }],
    ] as const;
    const observed = [];
    for (const [name, args] of requests) {
      assert.ok(names.includes(name), "expected advertised alias " + name);
      const result = await call(reader.client, name, args);
      observed.push({ name, error: result.error, message: result.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), requests.map(() => false), JSON.stringify(observed));
    assert.equal((await call(reader.client, "memory_manage", { op: "stats" })).error, false);
    const refused = await call(reader.client, "memory_write", { content: "not stored" });
    assert.equal(refused.error, true);
    assert.equal((await call(reader.client, "memory_manage", { op: "rollback", commit_id: seeded.body.commit.id })).error, true);
  } finally {
    await reader?.client.close();
    await writer.client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stdio rejects non-text queries/actions and malformed edge input before dispatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-input-types-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    const from = (await call(client, "memory_write", { content: "synthetic source" })).body.id;
    const to = (await call(client, "memory_write", { content: "synthetic destination" })).body.id;
    const before = (await call(client, "memory_stats", {})).body;
    const cases = [
      ["memory_search", { query: ["synthetic"] }, "query"],
      ["memory_context", { query: 15 }, "query"],
      ["memory_verify_action", { proposed_code_or_command: { wrong: true } }, "action"],
      ["memory_link", { from: [from], to, kind: "SUPPORTS" }, "from"],
      ["memory_record_causal", { from, to: [to], kind: "CAUSED_BY" }, "to"],
      ["memory_link", { from, to, kind: ["CONSTRAINED_BY"] }, "kind"],
      ["memory_link", { from, to, kind: "REPLACED_BY", weight: null }, "weight"],
    ] as const;
    const observed = [];
    for (const [name, args, field] of cases) {
      const r = await call(client, name, args);
      observed.push({ field, error: r.error, message: r.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), cases.map(() => true), JSON.stringify(observed));
    for (const x of observed) assert.match(String(x.message), new RegExp(x.field));
    assert.deepEqual((await call(client, "memory_stats", {})).body, before);
    assert.equal((await call(client, "memory_link", { from, to, kind: "SUPPORTS", weight: 0.8 })).error, false);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("stdio rejects malformed maintenance directions and commit ids without changing the synthetic store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-maintenance-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    const ordinary = (await call(client, "memory_write", { content: "synthetic ordinary fixture" })).body;
    const old = (await call(client, "memory_write", { content: "synthetic predecessor" })).body;
    const successor = (await call(client, "memory_write", { content: "synthetic successor", replaces: [old.id] })).body;
    const last = (await call(client, "memory_write", { content: "synthetic rollback target" })).body;
    const before = (await call(client, "memory_stats", {})).body;
    const cases = [
      ["memory_rollback_preview", { commit_id: String(last.commit.id) }, "commit_id"],
      ["memory_rollback", { commit_id: [last.commit.id] }, "commit_id"],
      ["memory_manage", { op: "archive", ids: [ordinary.id], archived: "false" }, "archived"],
      ["memory_manage", { op: "archive", ids: ordinary.id, id: ordinary.id }, "ids"],
      ["memory_manage", { op: "erase", ids: [successor.id], include_chain: "false", confirm: true }, "include_chain"],
    ] as const;
    const observed = [];
    for (const [name, args, field] of cases) {
      const r = await call(client, name, args);
      observed.push({ field, error: r.error, message: r.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), cases.map(() => true), JSON.stringify(observed));
    for (const x of observed) assert.match(String(x.message), new RegExp(x.field));
    assert.deepEqual((await call(client, "memory_stats", {})).body, before);
    const archive = await call(client, "memory_manage", { op: "archive", ids: [ordinary.id], archived: true });
    assert.equal(archive.error, false);
    assert.equal(archive.body.archived, 1);
    const restore = await call(client, "memory_manage", { op: "archive", ids: [ordinary.id], archived: false });
    assert.equal(restore.error, false);
    assert.equal(restore.body.restored, 1);
    assert.equal((await call(client, "memory_rollback_preview", { commit_id: last.commit.id })).error, false);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("stdio rejects invalid query controls rather than changing budgets or routing silently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-query-controls-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    await call(client, "memory_write", { content: "synthetic ordinary fact for query control tests" });
    const cases = [
      ["memory_search", { query: "synthetic", top_k: "2" }, "top_k"],
      ["memory_search", { query: "synthetic", latency_budget_ms: [] }, "latency_budget_ms"],
      ["memory_context", { query: "synthetic", max_tokens: "invalid" }, "max_tokens"],
      ["memory_context", { query: "synthetic", route: "false" }, "route"],
      ["memory_context", { query: "synthetic", omitted_offset: 0.5 }, "omitted_offset"],
      ["memory_context", { query: "synthetic", omitted_limit: 1.5 }, "omitted_limit"],
      ["memory_compile_context", { query: "synthetic", max_tokens: null }, "max_tokens"],
    ] as const;
    const observed = [];
    for (const [name, args, field] of cases) {
      const r = await call(client, name, args);
      observed.push({ field, error: r.error, message: r.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), cases.map(() => true), JSON.stringify(observed));
    for (const x of observed) assert.match(String(x.message), new RegExp(x.field));
    const valid = await call(client, "memory_context", {
      query: "synthetic", top_k: 2, route: false, max_tokens: 30, omitted_offset: 0, omitted_limit: 1,
    });
    assert.equal(valid.error, false);
    assert.equal(valid.body.max_tokens, 30);
    assert.equal(valid.body.route, undefined);
    assert.ok(Number.isInteger(valid.body.omitted_page.offset));
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("read-only stdio uses the existing reader management policy without storing or reading host files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-read-policy-"));
  const writer = connect(dir, false);
  let reader: ReturnType<typeof connect> | undefined;
  const allowed = [
    { op: "entity_list" },
    { op: "task_history", task_id: "00000000-0000-4000-8000-000000000001" },
    { op: "retention" },
    { op: "capture", text: "The synthetic cache timeout is ninety seconds." },
  ];
  function diskImage() {
    // SQLite can create a zero-length WAL sidecar even on a read-only open.
    // Treat absent and empty sidecars alike, but compare every database/WAL byte.
    const files = ["fixture.db", "fixture.db-wal"];
    return files.map(name => ({
      name, digest: createHash("sha256").update(existsSync(join(dir, name)) ? readFileSync(join(dir, name)) : Buffer.alloc(0)).digest("hex"),
    }));
  }
  try {
    await writer.ready;
    const seed = (await call(writer.client, "memory_write", { content: "synthetic fixture" })).body;
    const before = (await call(writer.client, "memory_stats", {})).body;
    // Confirm each existing operation is a pure read/preview even with write access.
    for (const args of allowed) assert.equal((await call(writer.client, "memory_manage", args)).error, false, args.op);
    assert.deepEqual((await call(writer.client, "memory_stats", {})).body, before);
    await writer.client.close();
    const image = diskImage();
    reader = connect(dir, true);
    await reader.ready;
    const observed = [];
    for (const args of allowed) {
      const r = await call(reader.client, "memory_manage", args);
      observed.push({ op: args.op, error: r.error, body: r.body });
    }
    assert.deepEqual(observed.map(r => r.error), allowed.map(() => false), JSON.stringify(observed));
    assert.equal(observed.find(r => r.op === "retention")!.body.applied, false);
    const fixture = join(dir, "host-fixture.txt");
    writeFileSync(fixture, "synthetic host file must not be read by this connection");
    const denied = [
      { op: "import-docs", paths: [fixture] },
      { op: "import-git", cwd: dir },
      { op: "candidate_list" },
      { op: "entity_save", revision: 0, entities: [] },
      { op: "archive", ids: [seed.id] },
      { op: "rollback", commit_id: seed.commit.id },
    ];
    for (const args of denied) assert.equal((await call(reader.client, "memory_manage", args)).error, true, args.op);
    assert.deepEqual((await call(reader.client, "memory_stats", {})).body, before);
    await reader.client.close();
    assert.deepEqual(diskImage(), image, "queries must not change the durable database or WAL bytes");
  } finally {
    await reader?.client.close();
    await writer.client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("stdio refuses malformed learning feedback and verification scope without changing memory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-feedback-scope-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    const seed = (await call(client, "memory_write", { content: "synthetic feedback fixture" })).body.id;
    const before = (await call(client, "memory_stats", {})).body;
    const cases = [
      ["memory_feedback", { node_ids: [[seed]] }, "node_ids"],
      ["memory_reinforce", { node_ids: [seed], outcome: null }, "outcome"],
      ["memory_feedback", { node_ids: [seed], outcome: ["failure"] }, "outcome"],
      ["memory_feedback", { node_ids: [seed], note: { wrong: true } }, "note"],
      ["memory_verify", { action: "synthetic check", principal: ["fixture"] }, "principal"],
      ["memory_verify", { action: "synthetic check", project: { wrong: true } }, "project"],
      ["memory_verify", { action: "synthetic check", environment: ["fixture"] }, "environment"],
    ] as const;
    const observed = [];
    for (const [name, args, field] of cases) {
      const r = await call(client, name, args);
      observed.push({ field, error: r.error, message: r.body.error });
    }
    assert.deepEqual(observed.map(x => x.error), cases.map(() => true), JSON.stringify(observed));
    for (const x of observed) assert.match(String(x.message), new RegExp(x.field));
    assert.deepEqual((await call(client, "memory_stats", {})).body, before);
    for (const outcome of ["success", "failure"]) {
      const valid = await call(client, "memory_feedback", { node_ids: [seed], outcome, note: "fixture observation" });
      assert.equal(valid.error, false);
      assert.equal(valid.body.outcome, outcome);
    }
    const verify = await call(client, "memory_verify", { action: "synthetic check", principal: "fixture", project: "project", environment: "local" });
    assert.equal(verify.error, false);
    assert.equal(verify.body.principal, "fixture");
    assert.equal(verify.body.project, "project");
    assert.equal(verify.body.environment, "local");
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("stdio discovery does not advertise an unavailable write end-time, and legacy null remains compatible", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-write-discovery-"));
  const { client, ready } = connect(dir, false);
  try {
    await ready;
    const listed = await client.listTools();
    const legacy = await call(client, "memory_upsert", {
      content: "synthetic open-ended legacy fact", valid_to: null,
    });
    assert.equal(legacy.error, false, "a legacy explicit null must remain accepted");
    const before = (await call(client, "memory_stats", {})).body;
    const refused = await call(client, "memory_write", {
      content: "synthetic unsupported closed fact", valid_to: "2030-01-01T00:00:00.000Z",
    });
    assert.equal(refused.error, true, "existing non-null refusal must remain in place");
    assert.deepEqual((await call(client, "memory_stats", {})).body, before);
    for (const name of ["memory_write", "memory_upsert", "memory_record"]) {
      const tool = listed.tools.find(t => t.name === name);
      assert.ok(tool, name);
      assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, "valid_to"), false,
        "discovery must not offer an end instant that this write cannot accept: " + name);
    }
    const core = listed.tools.find(t => t.name === "memory_write")!;
    assert.match(core.description ?? "", /open-ended/);
    assert.match(core.description ?? "", /replaces/);
    assert.match(core.description ?? "", /invalidate/);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("stdio preserves old text errors and adds real typed rejection receipts across restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-mcp-structured-errors-"));
  let first = connect(dir, false);
  let second: ReturnType<typeof connect> | undefined;
  try {
    await first.ready;
    const seeded = await call(first.client,"memory_write",{content:"Synthetic predecessor",request_id:"seed"});
    assert.equal(seeded.error,false);
    await new Promise(resolve=>setTimeout(resolve,5));
    const correction = {content:"Synthetic correction",request_id:"correction",strict_replaces:true,replaces:[seeded.body.id]};
    const winner = await call(first.client,"memory_write",correction);
    assert.equal(winner.error,false);
    const stats = await call(first.client,"memory_stats",{});
    const stale = await first.client.callTool({name:"memory_write",arguments:{...correction,request_id:"loser",content:"Synthetic loser"}});
    assert.equal(stale.isError,true);
    const payload = JSON.parse((stale.content as {type:string;text:string}[])[0]!.text);
    assert.match(payload.error,/predecessor already invalidated/);
    assert.deepEqual(payload.error_info,{version:1,code:"strict_replacement_conflict",outcome:"rejected",recovery:"refresh_state"});
    assert.deepEqual(stale.structuredContent,payload);
    await first.client.close();
    second=connect(dir,false);await second.ready;
    assert.deepEqual(await call(second.client,"memory_write",correction),winner);
    const wrong=await call(second.client,"memory_write",{...correction,content:"Different synthetic correction"});
    assert.equal(wrong.error,true);
    assert.equal(wrong.body.error,"request_id already used with different input");
    assert.deepEqual(wrong.body.error_info,{version:1,code:"write_request_key_conflict",outcome:"rejected",recovery:"inspect_request_key"});
    const invalid=await call(second.client,"memory_write",{content:"Synthetic invalid key",request_id:"has space"});
    assert.equal(invalid.error,true);
    assert.equal(invalid.body.error_info.code,"invalid_write_request_id");
    assert.deepEqual(await call(second.client,"memory_stats",{}),stats);
  }finally{
    await second?.client.close();
    await first.client.close();
    rmSync(dir,{recursive:true,force:true});
  }
});
