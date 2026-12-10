import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createCaptureScanner, type CaptureScan } from "../src/ingest/watch.js";

test("capture reconciliation extracts changed files once and reports confirmed removals", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "architecture.md");
  writeFileSync(source, "The index uses SQLite.");
  const scan = createCaptureScanner([dir], 20);
  assert.match(scan().candidates[0].content, /SQLite/);
  assert.deepEqual(scan(), { candidates: [], read: [], removed: [], skipped: [] });
  const tmp = join(dir, "change.tmp");
  writeFileSync(tmp, "The index uses PostgreSQL.");
  renameSync(tmp, source);
  assert.match(scan().candidates[0].content, /PostgreSQL/);
  rmSync(source);
  assert.equal(scan().removed.length, 1);
  assert.deepEqual(scan().removed, []);
});

test("compiled capture-watch recovers an initially missing directory and reports grouped log failures", { timeout: 12_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-watch-cli-"));
  const root = join(dir, "input");
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "capture-watch", root, "--interval-ms", "250"], {
    cwd: dir,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  });
  const next = async (): Promise<CaptureScan> => {
    const result = await lines.next();
    assert.equal(result.done, false);
    return JSON.parse(result.value);
  };
  assert.equal((await next()).skipped.length, 1);
  mkdirSync(root);
  writeFileSync(join(root, "runtime.log"), [
    "2026-12-10T14:20:00Z ERROR: queue worker disconnected",
    "2026-12-10T14:20:01Z [ERROR] queue worker disconnected",
    "2026-12-10T14:20:02Z INFO: service recovered",
    "    at untrusted-stack.js:12",
  ].join("\n"));
  const candidates = (await next()).candidates;
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].content, /queue worker disconnected \(2 occurrences in this log snapshot\)/);
  assert.match(candidates[0].provenance, /runtime\.log:1$/);
  assert.deepEqual(candidates[0].established_by, []);
  assert.equal(existsSync(join(dir, "data")), false);
});
