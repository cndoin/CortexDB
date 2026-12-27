import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MemoryService } from "../src/storage/service.js";
import { inspectDatabase } from "../src/storage/maintenance.js";

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/cli-entry.ts", ...args],
    { encoding: "utf8", timeout: 30_000 });
}

it("rejects same-ID stale FTS content, and accepts a rebuilt Unicode index on backup and restore", () => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-fts-drift-"));
  const source = join(dir, "source.db");
  const backup = join(dir, "backup.db");
  const restored = join(dir, "restored.db");
  try {
    const service = new MemoryService({ dbPath: source });
    try {
      service.upsert({ id: "volcano", content: "Ｖｏｌｃａｎｏ 火山" });
      service.upsert({ id: "other", content: "A normal unrelated statement" });
      assert.equal(inspectDatabase(source).ok, true);
      assert.equal(service.store.ftsSearch("volcano")[0]?.id, "volcano");
      service.store.db.prepare("UPDATE memory_fts SET content=? WHERE id=?").run("stale meadow", "volcano");
      assert.equal(service.store.ftsSearch("volcano").length, 0);
      assert.equal(service.store.ftsSearch("meadow")[0]?.id, "volcano");
    } finally { service.close(); }

    const check = cli("db-check", "--db", source);
    assert.equal(check.status, 1, check.stderr || check.stdout);
    assert.match(check.stdout, /FTS content does not match the source facts/);
    assert.doesNotMatch(check.stdout, /stale meadow|Ｖｏｌｃａｎｏ/);
    const rejected = cli("db-backup", backup, "--db", source);
    assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout);
    assert.equal(existsSync(backup), false);

    const repair = new MemoryService({ dbPath: source });
    try { assert.equal(repair.store.reindex(), 2); } finally { repair.close(); }
    assert.equal(cli("db-check", "--db", source).status, 0);
    assert.equal(cli("db-backup", backup, "--db", source).status, 0);
    assert.equal(cli("db-restore", backup, "--db", restored).status, 0);
    const copy = new MemoryService({ dbPath: restored });
    try {
      assert.equal(copy.store.getNode("volcano")?.content, "Ｖｏｌｃａｎｏ 火山");
      assert.equal(copy.store.ftsSearch("volcano")[0]?.id, "volcano");
      assert.equal(copy.store.ftsSearch("火山")[0]?.id, "volcano");
      assert.equal(copy.store.ftsSearch("meadow").length, 0);
      assert.equal(inspectDatabase(restored).ok, true);
    } finally { copy.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
