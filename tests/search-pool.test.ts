import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchPool } from "../src/mcp/search-pool.js";
import { MemoryService } from "../src/storage/service.js";

test("read-only search workers change encrypted projects and retire with the last service", async () => {
  const root = mkdtempSync(join(tmpdir(), "cortex-search-"));
  const workers: Worker[] = [];
  const pool = new SearchPool(1, () => {
    const worker = new Worker(new URL("./fixtures/search-worker.mjs", import.meta.url));
    workers.push(worker);
    return worker;
  });
  const open = (project: string) => {
    const service = new MemoryService({ dbPath: join(root, project + ".db"), encryptionKey: randomBytes(32) });
    service.upsert({ id: "shared", content: "Billing region " + project });
    return service;
  };
  const a = open("Osaka");
  const b = open("Kyoto");
  const job = (service: MemoryService) => ({
    profile: service.searchWorkerProfile("lexical")!, input: { query: "Billing region", mode: "lexical" }, now: Date.now(),
  });
  const request = AbortSignal.timeout(30_000);
  const run = (service: MemoryService) => pool.run(job(service), request, service.searchWorkerLifetime);
  try {
    assert.match((await run(a)).ranked[0].content, /Osaka/);
    assert.match((await run(b)).ranked[0].content, /Kyoto/);
    a.close();
    assert.match((await run(b)).ranked[0].content, /Kyoto/);
    assert.equal(workers.length, 1);
    await assert.rejects(pool.run({ ...job(b), input: { query: "" } }, request, b.searchWorkerLifetime));
    const exit = once(workers[0], "exit");
    b.close();
    await exit;
    assert.equal(workers[0].threadId, -1);
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
    if (!a.searchWorkerLifetime.aborted) a.close();
    if (!b.searchWorkerLifetime.aborted) b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("service closure cancels both running and queued searches", async () => {
  const service = new MemoryService({ dbPath: ":memory:" });
  const pool = new SearchPool(1, () => new Worker(new URL("./fixtures/search-worker.mjs", import.meta.url)));
  const job = { profile: { id: "cancel", path: ":memory:", config: service.config,
    fileKey: null, lowMemory: false, persistGraph: false }, input: {}, now: Date.now() };
  const run = () => pool.run(job, AbortSignal.timeout(5000), service.searchWorkerLifetime);
  const running = assert.rejects(run(), /Search service closed/);
  const queued = assert.rejects(run(), /Search service closed/);
  await Promise.resolve();
  service.close();
  await Promise.all([running, queued]);
  await assert.rejects(run(), /Search service closed/);
});
