import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { MemoryService } from "../dist/storage/service.js";
import { startRestServer } from "../dist/mcp/rest.js";

const { values } = parseArgs({
  options: {
    "duration-seconds": { type: "string", default: "60" },
    "interval-ms": { type: "string", default: "1000" },
    "scratch-dir": { type: "string" },
  },
});
const duration = Number(values["duration-seconds"]) * 1_000;
const interval = Number(values["interval-ms"]);
assert.ok(Number.isSafeInteger(duration) && duration >= 1_000 && duration <= 2_592_000_000,
  "duration must be between 1 second and 30 days");
assert.ok(Number.isSafeInteger(interval) && interval >= 250 && interval <= 60_000,
  "interval must be between 250 and 60000 milliseconds");

const dir = mkdtempSync(join(resolve(values["scratch-dir"] ?? tmpdir()), "cortexdb-soak-"));
const stop = new AbortController();
const interrupt = () => stop.abort();
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");
let service;
let server;
let cycles = 0;
let writes = 0;
let peak_rss_bytes = 0;
let max_cycle_ms = 0;

try {
  service = new MemoryService({ dbPath: join(dir, "soak.db") });
  server = await startRestServer({ context: { service, now: Date.now() }, clock: Date.now, port: 0 });
  const endpoint = `http://${server.host}:${server.port}`;
  const json = async (route, body) => {
    const response = await fetch(endpoint + route, {
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined ? {} : {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    return body === undefined ? payload : payload.result;
  };
  const canary = { content: "The northern observatory uses the sapphire mirror.", request_id: "soak-canary" };
  const first = await json("/v1/write", canary);
  writes++;
  const began = performance.now();
  let nextCheckpoint = 3_600_000;
  emit({ event: "started", at: new Date().toISOString(), duration_ms: duration, interval_ms: interval });
  while (!stop.signal.aborted && performance.now() - began < duration) {
    const start = performance.now();
    assert.equal((await json("/health")).ok, true);
    assert.equal((await json("/v1/write", canary)).id, first.id);
    const search = await json("/v1/search", { query: "northern observatory sapphire mirror", limit: 5 });
    assert.ok(search.ranked.some(({ id }) => id === first.id), "read-after-write canary disappeared");
    if (cycles % Math.ceil(60_000 / interval) === 0) {
      const added = await json("/v1/write", {
        content: `Periodic observation number ${writes} records a service checkpoint.`,
        request_id: `soak-checkpoint-${writes}`,
      });
      assert.ok(added.id);
      writes++;
    }
    cycles++;
    peak_rss_bytes = Math.max(peak_rss_bytes, process.memoryUsage().rss);
    max_cycle_ms = Math.max(max_cycle_ms, performance.now() - start);
    const elapsed = performance.now() - began;
    if (elapsed >= nextCheckpoint) {
      emit({ event: "checkpoint", elapsed_ms: Math.round(elapsed), cycles, writes, peak_rss_bytes });
      nextCheckpoint += 3_600_000;
    }
    const wait = Math.min(interval, duration - elapsed);
    if (wait > 0) {
      const beforeSleep = Date.now();
      await delay(wait, undefined, { signal: stop.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      assert.ok(Date.now() - beforeSleep < wait + 15_000, "unexpected gap between probe cycles");
    }
  }
  assert.ok(cycles > 0 || stop.signal.aborted, "the probe ran no complete cycle");
  assert.equal(service.store.db.pragma("quick_check", { simple: true }), "ok");
  assert.equal(service.stats().nodes, writes, "the store contains an unexpected number of rows");
  emit({
    event: stop.signal.aborted ? "interrupted" : "passed",
    elapsed_ms: Math.round(performance.now() - began), cycles, writes, peak_rss_bytes,
    max_cycle_ms: Number(max_cycle_ms.toFixed(2)),
  });
  if (stop.signal.aborted) process.exitCode = 130;
} catch (error) {
  emit({ event: "failed", cycles, writes, error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
} finally {
  await server?.close();
  service?.close();
  rmSync(dir, { recursive: true, force: true });
}
