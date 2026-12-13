import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadTenancy, permitsProjectTool, TenantAccess } from "../src/mcp/tenancy.js";
import { WorkQueue, WorkQueueFull, workQueueFromEnv } from "../src/mcp/work-queue.js";

test("queued cancellation frees capacity without interrupting the active operation", async () => {
  assert.throws(() => workQueueFromEnv({ CORTEXDB_MAX_QUEUED: "1.5" }), /integer/);
  assert.throws(() => new WorkQueue({ concurrent: 0 }), /limits/);
  assert.throws(() => new WorkQueue({ pending: -1 }), /limits/);
  const queue = new WorkQueue(workQueueFromEnv({ CORTEXDB_MAX_INFLIGHT: "1", CORTEXDB_MAX_QUEUED: "1" }));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const active = queue.run(new AbortController().signal, async () => {
    await gate;
    return "completed";
  });
  const queued = new AbortController();
  const cancelled = queue.run(queued.signal, async () => assert.fail("aborted waiter ran"));
  const failure = assert.rejects(cancelled, /client disconnected/);
  await assert.rejects(queue.run(new AbortController().signal, async () => undefined), WorkQueueFull);
  queued.abort(new Error("client disconnected"));
  await failure;
  const next = queue.run(new AbortController().signal, async () => { throw new Error("handler failed"); });
  const failed = assert.rejects(next, /handler failed/);
  release();
  assert.equal(await active, "completed");
  await failed;
  assert.equal(await queue.run(new AbortController().signal, async () => "ready"), "ready");
});

test("project grants isolate databases, gate reviewed writes, and retain audit outcomes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cortexdb-project-test-"));
  const filename = join(directory, "tenancy.json");
  const credential = () => {
    const secret = randomUUID();
    return { secret, sha256: createHash("sha256").update(secret).digest("hex") };
  };
  const writer = credential();
  const admin = credential();
  const separate = credential();
  const config = {
    root: "stores", auditLog: "audit.jsonl",
    projects: [
      { tenant: "team", project: "alpha", requireReview: true, tokens: [
        { role: "writer", sha256: writer.sha256 }, { role: "admin", sha256: admin.sha256 },
      ] },
      { tenant: "team", project: "beta", tokens: [{ role: "reader", sha256: separate.sha256 }] },
    ],
  };
  let access: TenantAccess | undefined;
  try {
    const valid = { CORTEXDB_TENANCY_FILE: filename };
    assert.equal(loadTenancy({}), undefined);
    assert.throws(() => loadTenancy({ CORTEXDB_TENANCY_FILE: "" }), /configuration file/);
    assert.throws(() => loadTenancy({ ...valid, CORTEXDB_PATH: filename }), /legacy database/);
    assert.throws(() => loadTenancy({ ...valid, CORTEXDB_READ_ONLY: "1" }), /legacy database/);
    assert.throws(() => loadTenancy({ ...valid, CORTEXDB_ENCRYPTION_KEY: "invalid" }), /hexadecimal/);
    assert.throws(() => loadTenancy({ ...valid, CORTEXDB_ENCRYPT: "1" }), /pre-provisioned/);
    assert.throws(() => loadTenancy({ ...valid, CORTEXDB_KEY_FILE: filename }), /regular key file/);
    for (const [bad, pattern] of [
      [[], /configuration object/],
      [{ ...config, root: "" }, /storage root/],
      [{ ...config, auditLog: "invalid.txt" }, /JSON Lines/],
      [{ ...config, projects: [{ ...config.projects[0], requireReview: "true" }] }, /boolean/],
      [{ ...config, projects: [{ ...config.projects[0], tenant: "invalid tenant" }] }, /identifiers/],
      [{ ...config, projects: [...config.projects, config.projects[0]] }, /Duplicate tenancy project/],
      [{ ...config, projects: [{ ...config.projects[0], tokens: [{ role: "owner", sha256: writer.sha256 }] }] }, /token requires/],
      [{ ...config, projects: [{ ...config.projects[0], tokens: [config.projects[0].tokens[0], config.projects[0].tokens[0]] }] }, /Duplicate tenancy token/],
    ] as const) {
      await writeFile(filename, JSON.stringify(bad));
      assert.throws(() => loadTenancy(valid), pattern);
    }
    await writeFile(filename, JSON.stringify(config));
    access = loadTenancy(valid)!;
    assert.equal(access.authenticate({}), undefined);
    assert.equal(access.authenticate({ authorization: "Bearer " }), undefined);
    const grant = access.authenticate({ authorization: `Bearer ${writer.secret}` })!;
    const owner = access.authenticate({ authorization: `Bearer ${admin.secret}` })!;
    const other = access.authenticate({ authorization: `Bearer ${separate.secret}` })!;
    assert.equal(access.matchesScope(grant, { "x-cortexdb-project": "beta" }), false);
    assert.equal(access.matchesScope(grant, { "x-cortexdb-tenant": "team", "x-cortexdb-project": "alpha" }), true);
    assert.throws(() => access!.service({ ...grant }), /unavailable/);
    const alpha = await access.service(grant);
    assert.equal(await access.service(owner), alpha);
    const badSidecar = join(directory, "stores", "tenant-team", "project-beta", "memory.db-wal");
    await mkdir(badSidecar, { recursive: true });
    await assert.rejects(access.service(other), /Invalid project database file/);
    await rmdir(badSidecar);
    const beta = await access.service(other);
    assert.deepEqual(await access.runTool(grant, "rest", "memory_write", {}, async () => assert.fail("writer bypassed review")), {
      allowed: false, result: undefined,
    });
    const id = "mem_project_runtime";
    await access.runTool(owner, "mcp", "memory_write", {}, async () => alpha.upsert({ id, content: "This fixture belongs to project alpha." }));
    assert.ok(alpha.store.getNode(id));
    assert.equal(beta.store.getNode(id), undefined);
    await assert.rejects(access.runTool(owner, "rest", "memory_manage", { op: "candidate_review" }, async () => {
      throw new Error("fixture error");
    }), /fixture error/);
    const audit = (await readFile(join(directory, "audit.jsonl"), "utf8")).trim().split("\n").map((row) => JSON.parse(row));
    assert.deepEqual(audit.map(({ stage }) => stage), ["denied", "started", "returned", "started", "failed"]);
    assert.ok(audit.every(({ actor }) => actor !== writer.sha256 && actor !== admin.sha256));
  } finally {
    await access?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("review-required projects keep candidate and mutation permissions separate", () => {
  assert.equal(permitsProjectTool("writer", "memory_manage", { op: "promote" }, true), false);
  assert.equal(permitsProjectTool("writer", "memory_manage", { op: "candidate_submit" }, true), true);
  assert.equal(permitsProjectTool("writer", "memory_manage", { op: "candidate_review" }, true), false);
  assert.equal(permitsProjectTool("admin", "memory_manage", { op: "candidate_review" }, true), true);
  assert.equal(permitsProjectTool("writer", "memory_write", { memory_type: "CONSTRAINT" }), false);
  assert.equal(permitsProjectTool("writer", "memory_write", { is_guardrail: true }), false);
  assert.equal(permitsProjectTool("writer", "memory_link", {}, true), true);
  assert.equal(permitsProjectTool("reader", "memory_write", {}), false);
  assert.equal(permitsProjectTool("reader", "memory_history", {}), true);
  assert.equal(permitsProjectTool("reader", "memory_manage", { op: "stats" }), true);
  assert.equal(permitsProjectTool("reader", "memory_manage", { op: "candidate_submit" }), false);
  assert.equal(permitsProjectTool("admin", "memory_manage", { op: "import-docs" }), false);
  assert.equal(permitsProjectTool("admin", "memory_manage", { op: 42 }), false);
});

test("a failed audit completion never causes a committed operation to be retried", async t => {
  const { ProjectAudit, auditCommit } = await import("../src/mcp/project-audit.js");
  const root = await mkdtemp(join(tmpdir(), "cortex-audit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "activity.jsonl");
  const audit = new ProjectAudit(file);
  const grant = { tenant: "local", project: "notes", credential: randomUUID(), role: "admin" as const };
  const receipt = { commit: { id: 1000000, hash: "1000000-abcdef01" } };
  assert.deepEqual(auditCommit(receipt.commit), receipt.commit);
  for (const value of [null, 1, {}, { id: 0, hash: "000000-abcdef01" }, { id: 1, hash: "private" },
    { id: 1, hash: "000002-abcdef01" }, { id: 1, hash: 42 }]) assert.equal(auditCommit(value), undefined);
  await assert.rejects(audit.run(grant, "mcp", "candidate_review", true, async () => {
    throw new Error("private error");
  }), /private error/);
  const logged = await readFile(file, "utf8");
  assert.doesNotMatch(logged, /private error/);
  assert.deepEqual(logged.trim().split("\n").map(line => JSON.parse(line).stage), ["started", "failed"]);
  let calls = 0;
  const result = await audit.run(grant, "rest", "memory_write", true, async () => {
    calls++;
    await rm(file);
    await mkdir(file);
    return receipt;
  });
  assert.equal(result, receipt);
  assert.equal(calls, 1);
  await assert.rejects(audit.run(grant, "rest", "memory_write", true, async () => calls++), /unavailable/);
  assert.equal(calls, 1);
});
