import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";

it("REST rejects malformed write, text and edge fields without storing or committing anything", { timeout: 60_000 }, async () => {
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
    // This test checks request rejection, not cold-start latency. Windows CI can
    // be CPU-contended while the full test matrix runs; still require a real
    // startup within a bounded 30s and retain every protocol assertion below.
    const deadline = Date.now() + 30_000;
    let base: string | undefined;
    while (!base && child.exitCode === null && Date.now() < deadline) {
      base = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)?.[0];
      if (!base) await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(base, "REST did not start within readiness deadline (exit=" + child.exitCode + "): " + stderr + " stdout=" + stdout.slice(-2000));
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
      ["memory_type", { content: "invalid enum", memory_type: "BOGUS" }],
      ["memory_type", { content: "invalid inherited enum", memory_type: "constructor" }],
      ["memory_type", { content: "invalid inherited profile", memory_type: "__proto__" }],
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
    for (const type of ["WORKING", "EPISODIC", "SEMANTIC", "PROCEDURAL", "CONSTRAINT", "PORTRAIT"]) {
      const valid = await post("/v1/write", { content: "synthetic explicit type " + type, memory_type: type });
      assert.equal(valid.status, 200, type);
      assert.equal(valid.payload.result.memory_type, type);
    }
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
    const old = (await post("/v1/write", { content: "synthetic predecessor" })).payload.result;
    const successor = (await post("/v1/write", { content: "synthetic successor", replaces: [old.id] })).payload.result;
    const last = (await post("/v1/write", { content: "synthetic rollback target" })).payload.result;
    const beforeManage = await post("/v1/manage", { op: "stats" });
    const manageCases = [
      [{ op: "rollback_preview", commit_id: String(last.commit.id) }, "commit_id"],
      [{ op: "rollback", commit_id: [last.commit.id] }, "commit_id"],
      [{ op: "archive", ids: [seedId], archived: "false" }, "archived"],
      [{ op: "archive", ids: seedId, id: seedId }, "ids"],
      [{ op: "erase", ids: [successor.id], include_chain: "false", confirm: true }, "include_chain"],
    ] as const;
    const manageResponses = [];
    for (const [body, field] of manageCases) {
      const r = await post("/v1/manage", body);
      manageResponses.push({ field, status: r.status, error: r.payload.error });
    }
    assert.deepEqual(manageResponses.map(r => r.status), manageCases.map(() => 400), JSON.stringify(manageResponses));
    for (const r of manageResponses) assert.match(String(r.error), new RegExp(r.field));
    assert.deepEqual(await post("/v1/manage", { op: "stats" }), beforeManage);
    assert.equal((await post("/v1/manage", { op: "archive", ids: [seedId], archived: true })).payload.result.archived, 1);
    assert.equal((await post("/v1/manage", { op: "archive", ids: [seedId], archived: false })).payload.result.restored, 1);
    assert.equal((await post("/v1/manage", { op: "rollback_preview", commit_id: last.commit.id })).status, 200);
    const controls = [
      ["/v1/search", { query: "synthetic", top_k: "2" }, "top_k"],
      ["/v1/search", { query: "synthetic", latency_budget_ms: [] }, "latency_budget_ms"],
      ["/v1/context", { query: "synthetic", max_tokens: "invalid" }, "max_tokens"],
      ["/v1/context", { query: "synthetic", route: "false" }, "route"],
      ["/v1/context", { query: "synthetic", omitted_offset: 0.5 }, "omitted_offset"],
      ["/v1/context", { query: "synthetic", omitted_limit: 1.5 }, "omitted_limit"],
      ["/v1/context", { query: "synthetic", max_tokens: null }, "max_tokens"],
    ] as const;
    const controlResponses = [];
    for (const [path, body, field] of controls) {
      const r = await post(path, body);
      controlResponses.push({ field, status: r.status, error: r.payload.error });
    }
    assert.deepEqual(controlResponses.map(r => r.status), controls.map(() => 400), JSON.stringify(controlResponses));
    for (const r of controlResponses) assert.match(String(r.error), new RegExp(r.field));
    const validContext = await post("/v1/context", {
      query: "synthetic", top_k: 2, route: false, max_tokens: 30, omitted_offset: 0, omitted_limit: 1,
    });
    assert.equal(validContext.status, 200);
    assert.equal(validContext.payload.result.max_tokens, 30);
    assert.equal(validContext.payload.result.route, undefined);
    assert.ok(Number.isInteger(validContext.payload.result.omitted_page.offset));
    const beforeFeedback = await post("/v1/manage", { op: "stats" });
    const feedbackCases = [
      ["/v1/feedback", { node_ids: [[seedId]] }, "node_ids"],
      ["/v1/feedback", { node_ids: [seedId], outcome: null }, "outcome"],
      ["/v1/feedback", { node_ids: [seedId], outcome: ["failure"] }, "outcome"],
      ["/v1/feedback", { node_ids: [seedId], note: { wrong: true } }, "note"],
      ["/v1/verify", { action: "synthetic check", principal: ["fixture"] }, "principal"],
      ["/v1/verify", { action: "synthetic check", project: { wrong: true } }, "project"],
      ["/v1/verify", { action: "synthetic check", environment: ["fixture"] }, "environment"],
    ] as const;
    const feedbackResponses = [];
    for (const [path, body, field] of feedbackCases) {
      const r = await post(path, body);
      feedbackResponses.push({ field, status: r.status, error: r.payload.error });
    }
    assert.deepEqual(feedbackResponses.map(r => r.status), feedbackCases.map(() => 400), JSON.stringify(feedbackResponses));
    for (const r of feedbackResponses) assert.match(String(r.error), new RegExp(r.field));
    assert.deepEqual(await post("/v1/manage", { op: "stats" }), beforeFeedback);
    for (const outcome of ["success", "failure"]) {
      const valid = await post("/v1/feedback", { node_ids: [seedId], outcome, note: "fixture observation" });
      assert.equal(valid.status, 200);
      assert.equal(valid.payload.result.outcome, outcome);
    }
    const verified = await post("/v1/verify", { action: "synthetic check", principal: "fixture", project: "project", environment: "local" });
    assert.equal(verified.status, 200);
    assert.equal(verified.payload.result.principal, "fixture");
    assert.equal(verified.payload.result.project, "project");
    assert.equal(verified.payload.result.environment, "local");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});
