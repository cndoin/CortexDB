import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { createCaptureScanner, type CaptureScan } from "../src/ingest/watch.js";
import { openCaptureCheckpoint } from "../src/ingest/checkpoint.js";
import { resolveCapturePath } from "../src/ingest/documents.js";
import Database from "better-sqlite3";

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

test("compiled capture-watch resumes across processes and ignores its checkpoint files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-watch-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "architecture.md");
  const removed = join(dir, "old.md");
  const another = join(dir, "new.md");
  const checkpoint = join(dir, "checkpoint.json");
  const invoke = (root = dir, state = checkpoint) => spawnSync(
    process.execPath, [resolve("dist/cli.js"), "capture-watch", root, "--state", state, "--once"],
    { cwd: dir, encoding: "utf8" },
  );
  const once = (): CaptureScan => {
    const child = invoke();
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };

  writeFileSync(source, "The index uses SQLite.");
  writeFileSync(removed, "The queue uses Redis.");
  assert.deepEqual(once().read, ["architecture.md", "old.md"]);
  assert.deepEqual(once(), { candidates: [], read: [], removed: [], skipped: [] });
  writeFileSync(source, "The index uses PostgreSQL.");
  writeFileSync(another, "The queue uses Kafka.");
  rmSync(removed);
  const resumed = once();
  assert.deepEqual(resumed.read, ["architecture.md", "new.md"]);
  assert.deepEqual(resumed.removed, ["old.md"]);
  assert.deepEqual(resumed.skipped, []);
  assert.match(resumed.candidates.map(({ content }) => content).join(" "), /PostgreSQL/);
  assert.deepEqual(once().read, []);
  assert.match(invoke(source).stderr, /different input paths/);

  const external = join(dir, "normal.sqlite");
  const db = new Database(external);
  db.exec("CREATE TABLE external (id INTEGER)");
  db.close();
  const refused = invoke(dir, external);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not a CortexDB capture checkpoint/);
  const intact = new Database(external, { readonly: true });
  try {
    assert.deepEqual(intact.prepare("SELECT name FROM sqlite_schema").pluck().all(), ["external"]);
  } finally {
    intact.close();
  }
});

test("missing nested capture roots keep the same checkpoint identity through directory aliases", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-watch-alias-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const physical = join(dir, "physical");
  const alias = join(dir, "alias");
  mkdirSync(physical);
  symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");
  const pending = join(alias, "nested", "source");
  const first = resolveCapturePath(pending);
  assert.equal(first, resolveCapturePath(join(physical, "nested", "source")));
  assert.notEqual(resolveCapturePath(alias), resolveCapturePath(physical));
  mkdirSync(pending, { recursive: true });
  assert.equal(resolveCapturePath(pending), first);
});

test("checkpoint rejects a stale writer instead of overwriting its progress", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-watch-checkpoint-"));
  const path = join(dir, "watch.sqlite");
  const first = openCaptureCheckpoint(path, [dir]);
  const second = openCaptureCheckpoint(path, [dir]);
  t.after(() => {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  });
  first.save(new Map([[join(dir, "one.md"), "stamp"]]));
  assert.throws(() => second.save(new Map([[join(dir, "two.md"), "another stamp"]])), /Another watcher/);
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
