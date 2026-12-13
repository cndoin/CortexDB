import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";

test("compiled consolidation previews duplicates, archives expired facts and keeps erasure advisory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortexdb-consolidate-"));
  const dbPath = join(dir, "memory.db");
  const service = new MemoryService({ dbPath });
  t.after(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const dates = { valid_from: "2000-01-01T00:00:00Z", valid_to: "2001-01-01T00:00:00Z" };
  service.bulkLoad([
    { id: "duplicate-a", content: "The timeout is five seconds.", topic: "runtime", valid_from: dates.valid_from },
    { id: "duplicate-b", content: "The timeout is  five seconds.", topic: "runtime", valid_from: dates.valid_from },
    { id: "separate", content: "The timeout is five seconds.", topic: "runtime", session_id: "other", valid_from: dates.valid_from },
    { id: "different-topic", content: "The timeout is five seconds.", topic: "tools", valid_from: dates.valid_from },
    { id: "archive", content: "The worker used version 1.", topic: "archive", ...dates },
    { id: "erase", content: "The worker used version 2.", topic: "manual", ...dates },
    { id: "guardrail", content: "Always keep the backup.", topic: "archive", is_guardrail: true, ...dates },
  ]);
  const run = (...extra: string[]) => {
    const result = spawnSync(process.execPath, [
      "dist/cli.js", "db-consolidate", "--db", dbPath, "--policy", "archive-idle:0/archive/archive,erase-old:0/erase/manual",
      ...extra,
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const report = run();
  assert.deepEqual(report.duplicate_candidates, [["duplicate-a", "duplicate-b"]]);
  assert.deepEqual(report.archive_candidates.map(({ id }: { id: string }) => id), ["archive"]);
  assert.deepEqual(report.erase_recommendations.map(({ id }: { id: string }) => id), ["erase"]);
  assert.equal(report.archived, 0);
  assert.equal(service.store.getNode("archive")?.archived_at, null);
  assert.equal(run("--archive").archived, 1);
  assert.ok(service.store.getNode("archive")?.archived_at);
  assert.ok(service.store.getNode("erase"));
  assert.equal(service.store.getNode("guardrail")?.archived_at, null);
  assert.equal(run("--archive").archived, 0);
});

test("manual consolidation binds approval to unchanged rows and excludes runtime-specific fixes", async t => {
  const { consolidateSelectedMemories: merge } = await import("../src/storage/merge-memories.js");
  const service = new MemoryService({ dbPath: ":memory:" });
  t.after(() => service.close());
  for (const id of ["one", "two", "scoped", "rule", "other"]) {
    service.upsert({ id, content: "Store logs for one week.", is_guardrail: id === "rule",
      session_id: id === "scoped" ? "scoped-task:private" : id === "other" ? "separate" : "" });
  }
  assert.throws(() => merge(service, "one", ["one"]), /distinct/);
  assert.throws(() => merge(service, "one", ["missing"]), /missing/);
  assert.throws(() => merge(service, "one", ["rule"]), /guardrail/);
  assert.throws(() => merge(service, "one", ["scoped"]), /Runtime-specific/);
  assert.throws(() => merge(service, "one", ["other"]), /same type/);
  const preview = merge(service, "one", ["two"]);
  assert.ok("receipt" in preview);
  service.upsert({ id: "two", content: "Store logs for seven days." });
  assert.throws(() => merge(service, "one", ["two"], preview.receipt), /changed/);
  const fresh = merge(service, "one", ["two"]);
  assert.ok("receipt" in fresh);
  const applied = merge(service, "one", ["two"], fresh.receipt);
  assert.deepEqual(new Set(applied.superseded), new Set(["one", "two"]));
  assert.throws(() => merge(service, "one", ["two"], fresh.receipt), /valid/);
});
