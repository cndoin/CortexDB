import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { importCollisions } from "../src/storage/maintenance.js";

const cli = (...args: string[]) => execFileSync(process.execPath, [
  "--import", "tsx", "src/cli-entry.ts", ...args,
], { encoding: "utf8", env: { ...process.env, CORTEXDB_NEURAL: "0" } });

for (const mode of ["skip", "replace"] as const) {
  test(`CLI import ${mode} cannot restore a reserved rolled-back ID or its edges`, () => {
    const root = mkdtempSync(join(tmpdir(), "cortexdb-import-reserved-"));
    const sourcePath = join(root, "source.db");
    const dbPath = join(root, "target.db");
    const file = join(root, "export.json");
    try {
      const source = new MemoryService({ dbPath: sourcePath });
      try {
        source.upsert({ id: "stable", content: "synthetic remote stable" });
        source.upsert({ id: "reserved", content: "synthetic stale" });
        source.upsert({ id: "novel", content: "synthetic novel" });
        source.recordCausal("reserved", "novel", "SUPPORTS");
        source.recordCausal("stable", "novel", "SUPPORTS");
      } finally {
        source.close();
      }
      const target = new MemoryService({ dbPath });
      try {
        target.upsert({ id: "stable", content: "synthetic local stable" });
        const old = target.upsert({ id: "reserved", content: "rolled-back synthetic" });
        target.rollback(old.commit.id);
        assert.ok(target.store.hasAllocatedId("reserved"));
        assert.equal(target.store.getNode("reserved"), undefined);
        assert.throws(() => target.upsert({ id: "reserved", content: "another fact" }), /already allocated/);
      } finally {
        target.close();
      }
      cli("db-export", file, "--db", sourcePath);
      const dry = JSON.parse(cli("db-import", file, "--db", dbPath, "--dry-run", ...(mode === "replace" ? ["--replace"] : [])));
      assert.equal(dry.toInsert, 1);
      assert.deepEqual(new Set(dry.collisions), new Set(["stable", "reserved"]));
      assert.equal(dry.edges, 2); // Keep the total supplied edge count.
      assert.equal(dry.importableEdges, 1);
      assert.deepEqual(dry.unreplaceable, ["reserved"]);
      const result = cli("db-import", file, "--db", dbPath, ...(mode === "replace" ? ["--replace"] : []));
      assert.match(result, mode === "replace"
        ? /imported 2 facts \(1 skipped as existing or reserved\) and 1 edges/
        : /imported 1 facts \(2 skipped as existing or reserved\) and 1 edges/);
      const actual = new MemoryService({ dbPath });
      try {
        assert.equal(actual.store.getNode("reserved"), undefined);
        assert.ok(actual.store.hasAllocatedId("reserved"));
        assert.equal(actual.store.getNode("stable")?.content, `synthetic ${mode === "replace" ? "remote" : "local"} stable`);
        assert.equal(actual.store.getNode("novel")?.content, "synthetic novel");
        assert.equal(actual.stats().nodes, 2);
        assert.equal(actual.stats().edges, 1);
        assert.deepEqual(actual.exportStore().edges.map(({ from, to }) => [from, to]), [["stable", "novel"]]);
      } finally {
        actual.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("read-only import preview sees historical reservations before the reservation-table migration", () => {
  const root = mkdtempSync(join(tmpdir(), "cortexdb-import-legacy-reserved-"));
  const dbPath = join(root, "legacy.db");
  try {
    const service = new MemoryService({ dbPath });
    let document;
    try {
      const first = service.upsert({ id: "reserved", content: "synthetic legacy fact" });
      document = service.exportStore();
      service.rollback(first.commit.id);
      // Simulate the pre-reservation-table read shape, retaining its ledger.
      service.store.db.exec("DROP TRIGGER reserve_memory_id; DROP TABLE memory_write_requests; DROP TABLE memory_ids; PRAGMA user_version = 0");
    } finally {
      service.close();
    }
    assert.deepEqual(importCollisions(dbPath, document!), new Set(["reserved"]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
