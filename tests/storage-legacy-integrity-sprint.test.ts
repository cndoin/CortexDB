import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { MemoryService } from "../src/storage/service.js";
import { inspectDatabase } from "../src/storage/maintenance.js";
const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/cli-entry.ts", ...args],
  { encoding: "utf8", timeout: 30_000 });

for (const version of [2, 3]) {
  it(`accepts healthy v${version} backups but refuses missing request ledgers that migration cannot recover`, () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-legacy-integrity-"));
    try {
      const source = join(dir, "source.db");
      const good = join(dir, "good.db");
      const rejected = join(dir, "rejected.db");
      const service = new MemoryService({ dbPath: source });
      const original = service.upsert({ id: "keep", content: "synthetic migration fact", request_id: "keep-once" });
      try {
        // Match the historical schema: v2 predates embedding security; both
        // v2 and v3 predate the mandatory v4 archive column.
        if (version === 2) service.store.db.exec(`
          DROP TRIGGER seal_embedding_insert; DROP TRIGGER seal_embedding_update;
          DROP TABLE memory_embedding_security; ALTER TABLE memory_embeddings DROP COLUMN encrypted
        `);
        service.store.db.exec(`DROP INDEX idx_studio_activity; DROP INDEX idx_studio_expiry; ALTER TABLE memory_nodes DROP COLUMN archived_at; PRAGMA user_version=${version};`);
      } finally { service.close(); }
      assert.equal(inspectDatabase(source).ok, true);
      assert.equal(cli("db-backup", good, "--db", source).status, 0);
      const migrated = new MemoryService({ dbPath: good });
      try {
        assert.deepEqual(migrated.upsert({ id: "keep", content: "synthetic migration fact", request_id: "keep-once" }), original);
        assert.equal(inspectDatabase(good).ok, true);
      } finally { migrated.close(); }

      const db = new Database(source);
      try { db.exec("DROP TABLE memory_write_requests"); } finally { db.close(); }
      const check = cli("db-check", "--db", source);
      assert.equal(check.status, 1, check.stderr || check.stdout);
      assert.match(check.stdout, /missing required table memory_write_requests/);
      const backup = cli("db-backup", rejected, "--db", source);
      assert.equal(backup.status, 1, backup.stderr || backup.stdout);
      assert.equal(existsSync(rejected), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
