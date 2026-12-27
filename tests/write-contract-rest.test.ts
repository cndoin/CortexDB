import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";

it("REST rejects malformed write, text and edge fields without storing or committing anything", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-write-rest-contract-"));
  const args = process.env.CORTEXDB_MCP_TEST_DIST === "1"
    ? [fileURLToPath(new URL("../dist/cli.js", import.meta.url))]
    : ["--import", "tsx", fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url))];
  const child: ChildProcess = spawn(process.execPath, [...args, "serve", "--port", "0", "--host", "127.0.0.1", "--db", join(dir, "fixture.db")], {
    env: { NODE_ENV: "test", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, CORTEXDB_NEURAL: "0", TMPDIR: dir, TMP: dir, TEMP: dir },
    stdio: ["pipe", "pipe", "pipe"],
  } as SpawnOptions) as ChildProcess;
  child.stdin?.end();
  assert.ok(child.stdout && child.stderr);
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  const exited = once(child, "exit");
  try {
    const deadline = Date.now() + 10_000;
    let base: string | undefined;
    while (!base && child.exitCode === null && Date.now() < deadline) {
      base = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)?.[0];
      if (!base) await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(base, "REST did not start: " + stderr);
    async function post(path: string, body: unknown) {
      const response = await fetch(base + path, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(2000),
      });
      return { status: response.status, payload: await response.json() };
    }
    const seeded = await post("/v1/write", { content: "synthetic valid fact", is_guardrail: false });
    assert.equal(seeded.status, 200);
    const seedId = seeded.payload.result.id;
    const before = await post("/v1/manage", { op: "stats" });
    assert.equal(before.status, 200);
    const cases = [
      ["content", { content: { wrong: true } }],
      ["is_guardrail", { content: "wrong flag", is_guardrail: "false" }],
      ["replaces", { content: "wrong replaces", replaces: seedId }],
      ["links", { content: "wrong link", links: [{ to: seedId, kind: null }] }],
      ["request_id", { content: "wrong request id", request_id: { wrong: true } }],
    ] as const;
    const responses = [];
    for (const [field, body] of cases) {
      const r = await post("/v1/write", body);
      responses.push({ field, status: r.status, error: r.payload.error });
    }
    assert.deepEqual(responses.map(r => r.status), cases.map(() => 400), JSON.stringify(responses));
    for (const r of responses) assert.match(String(r.error), new RegExp(r.field));
    const after = await post("/v1/manage", { op: "stats" });
    assert.deepEqual(after, before);
    const another = await post("/v1/write", { content: "after invalid requests" });
    assert.equal(another.status, 200);
    const to = another.payload.result.id;
    const beforeEdge = await post("/v1/manage", { op: "stats" });
    const toolCases = [
      ["/v1/search", { query: ["synthetic"] }, "query"],
      ["/v1/context", { query: 15 }, "query"],
      ["/v1/verify", { action: { wrong: true } }, "action"],
      ["/v1/link", { from: [seedId], to, kind: "SUPPORTS" }, "from"],
      ["/v1/link", { from: seedId, to: [to], kind: "CAUSED_BY" }, "to"],
      ["/v1/link", { from: seedId, to, kind: ["CONSTRAINED_BY"] }, "kind"],
      ["/v1/link", { from: seedId, to, kind: "REPLACED_BY", weight: null }, "weight"],
    ] as const;
    const toolResponses = [];
    for (const [path, body, field] of toolCases) {
      const r = await post(path, body);
      toolResponses.push({ field, status: r.status, error: r.payload.error });
    }
    assert.deepEqual(toolResponses.map(r => r.status), toolCases.map(() => 400), JSON.stringify(toolResponses));
    for (const r of toolResponses) assert.match(String(r.error), new RegExp(r.field));
    assert.deepEqual(await post("/v1/manage", { op: "stats" }), beforeEdge);
    assert.equal((await post("/v1/link", { from: seedId, to, kind: "SUPPORTS", weight: 0.8 })).status, 200);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
