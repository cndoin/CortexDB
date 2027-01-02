import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { knownRejection } from "../src/mcp/error-response.js";
import { rejectionInfo, rejectionMatchesTool } from "../src/mcp/error-contract.js";
import { startRestServer } from "../src/mcp/rest.js";
import { write, link, feedback, manage } from "../src/mcp/handlers.js";
import { MemoryService } from "../src/storage/service.js";
import { admitWrite } from "../src/storage/write-admission.js";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "writer-admission-"));
  const dbPath = join(dir, "test.db");
  const service = new MemoryService({ dbPath });
  const db = service.store.db;
  const locker = new Database(dbPath, { fileMustExist: true });
  t.after(() => {
    locker.close();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.pragma("busy_timeout = 725");
  const timeout = () => db.pragma("busy_timeout", { simple: true });
  const count = () => db.prepare("SELECT COUNT(*) FROM memory_nodes").pluck().get();
  return { service, db, locker, timeout, count, controller: new AbortController() };
}

test("a lock yields to timers, restores the connection and executes each body once", async t => {
  const { db, locker, timeout, controller } = fixture(t);
  locker.exec("BEGIN IMMEDIATE");
  const started: number[] = [];
  const pending = [0, 1, 2].map(i => admitWrite(db, controller.signal, () => {
    started.push(i);
    assert.ok(db.inTransaction);
    assert.equal(timeout(), 725);
    return i;
  }));
  assert.equal(timeout(), 725);
  assert.equal(db.inTransaction, false);
  await delay(30);
  assert.deepEqual(started, []);
  locker.exec("ROLLBACK");
  assert.deepEqual(await Promise.all(pending), [0, 1, 2]);
  assert.deepEqual(started.sort(), [0, 1, 2]);
  assert.equal(timeout(), 725);
  assert.equal(db.inTransaction, false);
});

test("busy inside the body rolls back, never retries or asserts rejection", async t => {
  const { db, service, timeout, count, controller } = fixture(t);
  let runs = 0;
  const error = Object.assign(new Error("busy in body"), { code: "SQLITE_BUSY" });
  await assert.rejects(admitWrite(db, controller.signal, () => {
    runs++;
    service.upsert({ content: "discarded", request_id: "discard-me" });
    throw error;
  }), e => e === error && !knownRejection(e));
  assert.equal(runs, 1);
  assert.equal(count(), 0);
  assert.equal(timeout(), 725);
  assert.equal(db.inTransaction, false);
});

test("only an exhausted BEGIN returns database_busy, scoped to the write operation", async t => {
  const { db, locker, timeout, controller } = fixture(t);
  locker.exec("BEGIN IMMEDIATE");
  await assert.rejects(admitWrite(db, controller.signal, () => assert.fail("body ran"), 35), error => {
    const info = rejectionInfo("database_busy");
    assert.deepEqual(knownRejection(error), { status: 503, info });
    assert.equal(rejectionMatchesTool(info, "memory_write", {}), true);
    assert.equal(rejectionMatchesTool(info, "memory_manage", {}), false);
    assert.equal(rejectionMatchesTool(info, "memory_manage", { op: "stats" }), false);
    assert.equal(rejectionMatchesTool(info, "memory_manage", { op: "archive" }), true);
    assert.equal(rejectionMatchesTool(info, "memory_feedback", {}), true);
    assert.equal(rejectionMatchesTool(info, "memory_link", {}), true);
    return true;
  });
  assert.equal(timeout(), 725);
  assert.equal(db.inTransaction, false);
});

test("aborted and revoked requests never commit after release", async t => {
  const { service, locker, count, controller } = fixture(t);
  locker.exec("BEGIN IMMEDIATE");
  const context = { service, now: Date.now(), signal: controller.signal };
  const aborted = write({ content: "cancelled" }, context);
  let granted = true;
  const revoked = write({ content: "revoked" }, {
    ...context, signal: new AbortController().signal, mayWrite: () => granted,
  });
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });
  granted = false;
  locker.exec("ROLLBACK");
  await assert.rejects(revoked, /access changed/);
  assert.equal(count(), 0);
});

test("the clock is read at admission and does not leak across requests", async t => {
  const { service, locker, controller } = fixture(t);
  const now = Date.parse("2026-02-10T00:00:00Z");
  service.pinClock(now);
  locker.exec("BEGIN IMMEDIATE");
  let clock = now;
  const pending = write({ content: "held" }, {
    service, now, signal: controller.signal, writeClock: () => clock,
  });
  clock += 1000;
  locker.exec("ROLLBACK");
  const { id } = await pending;
  assert.equal(service.store.getNode(String(id))?.valid_from, new Date(clock).toISOString());
  const next = service.upsert({ content: "later" });
  assert.equal(next.node.valid_from, new Date(now).toISOString());
});

test("REST deadline while waiting prevents a late write and retains an unknown outcome", async t => {
  const { service, locker, count } = fixture(t);
  const api = await startRestServer({ port: 0, context: { service, now: Date.now() }, requestTimeoutMs: 120 });
  try {
    locker.exec("BEGIN IMMEDIATE");
    const response = await fetch(`http://127.0.0.1:${api.port}/v1/write`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "deadline", request_id: "expired" }),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "request timed out", timeout_ms: 120 });
    locker.exec("ROLLBACK");
    await delay(200);
    assert.equal(count(), 0);
  } finally {
    await api.close();
  }
});

test("link, feedback and maintenance recheck their grants after waiting and leave no work", async t => {
  const { service, db, locker, controller } = fixture(t);
  const a = service.upsert({ content: "first" }).node.id;
  const b = service.upsert({ content: "second" }).node.id;
  const commits = () => db.prepare("SELECT count(*) FROM memory_commits").pluck().get();
  const before = commits();
  let allowed = true;
  const context = { service, now: Date.now(), signal: controller.signal, mayWrite: () => allowed };
  locker.exec("BEGIN IMMEDIATE");
  const pending = Promise.allSettled([
    link({ from: a, to: b, kind: "SUPPORTS" }, context),
    feedback({ node_ids: [a], outcome: "success" }, context),
    manage({ op: "archive", ids: [a], confirm: true }, context),
  ]);
  await delay(25);
  allowed = false;
  locker.exec("ROLLBACK");
  for (const item of await pending) {
    assert.equal(item.status, "rejected");
    assert.equal(item.reason.statusCode, 403);
  }
  assert.equal(commits(), before);
  assert.equal(service.store.allEdges().length, 0);
});

test("a delayed timeout callback cannot authorize an expired write", async t => {
  const { service, count, controller } = fixture(t);
  await assert.rejects(write({ content: "too late" }, {
    service, now: Date.now(), signal: controller.signal, deadline: performance.now() - 1,
  }), { statusCode: 503 });
  assert.equal(count(), 0);
});

test("an embedded REST clock applies to writes and immediate search", async t => {
  const { service } = fixture(t);
  const now = Date.parse("2025-01-05T00:00:00Z");
  const api = await startRestServer({ port: 0, context: { service, now } });
  try {
    const post = async (route: string, payload: object) => {
      const response = await fetch(`http://127.0.0.1:${api.port}/v1/${route}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const content = "Mars rover checkpoint Indigo";
    const saved = await post("write", { content });
    assert.equal(saved.valid_from, new Date(now).toISOString());
    const search = await post("search", { query: content, mode: "lexical" });
    assert.equal(search.ranked[0].id, saved.id);
  } finally { await api.close(); }
});
