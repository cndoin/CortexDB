import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
