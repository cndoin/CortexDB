/**
 * Schema migration (module 01).
 *
 * WHY THE MIGRATION PATH NEEDS ITS OWN SUITE. Every other test starts from a fresh database, which takes the
 * CREATE TABLE branch. The ALTER branch only runs against a file written by an older build, and it is the branch
 * a user hits when they upgrade -- with data they cannot afford to lose.
 *
 * The migration here is COLUMN-PRESENCE driven rather than version driven: it inspects the actual columns and
 * adds what is missing. That is more robust than a version counter (a hand-edited or partially-migrated file
 * still converges) and it is why the tests construct old shapes by hand rather than by lying about a version.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import Database from "better-sqlite3";
import { MemoryService } from "../src/storage/service.js";
import { STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-migrate-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it("adds archive markers to v3 stores that skipped the column", () => {
  const path = join(dir, "v3.db");
  const before = new MemoryService({ dbPath: path, fullTextIndex: false });
  try {
    before.upsert({ id: "kept", content: "Existing memory survives the migration." });
    // A real v3 file has neither Studio index. Remove dependent indexes before simulating that layout.
    before.store.db.exec("DROP INDEX idx_studio_activity; DROP INDEX idx_studio_expiry; ALTER TABLE memory_nodes DROP COLUMN archived_at; PRAGMA user_version = 3;");
  } finally {
    before.close();
  }
  const service = new MemoryService({ dbPath: path, fullTextIndex: false });
  try {
    assert.equal(service.store.db.pragma("user_version", { simple: true }), STORAGE_SCHEMA_VERSION);
    assert.equal(service.store.db.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name IN ('idx_studio_activity','idx_studio_expiry')").pluck().get(),2);
    const archivedAt = new Date(NOW).toISOString();
    service.store.setArchived("kept", archivedAt);
    assert.equal(service.exportStore().nodes[0]?.archived_at, archivedAt);
    assert.equal(service.store.getNode("kept")?.content, "Existing memory survives the migration.");
    assert.equal(service.store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts'").get(), undefined);
  } finally {
    service.close();
  }
});

/** A V1-shaped store: no `valid_to`, no `recorded_at`, no `memory_type`. */
function writeV1Store(path: string, facts: { id: string; content: string; invalidated_at: string | null }[]) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE memory_nodes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      valid_from TEXT NOT NULL,
      invalidated_at TEXT,
      source_authority TEXT NOT NULL DEFAULT 'AI_INFERRED',
      alpha REAL NOT NULL DEFAULT 0.6,
      validation_count INTEGER NOT NULL DEFAULT 0,
      last_activated_at TEXT NOT NULL,
      is_guardrail INTEGER NOT NULL DEFAULT 0,
      session_id TEXT NOT NULL DEFAULT '',
      topic TEXT NOT NULL DEFAULT '',
      created_commit INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE memory_fts USING fts5(id UNINDEXED, content, tokenize = 'porter unicode61');
  `);
  const insert = db.prepare(
    `INSERT INTO memory_nodes (id, content, valid_from, invalidated_at, last_activated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const fts = db.prepare("INSERT INTO memory_fts (id, content) VALUES (?, ?)");
  for (const fact of facts) {
    insert.run(fact.id, fact.content, "2025-01-01T00:00:00.000Z", fact.invalidated_at, "2025-01-01T00:00:00.000Z");
    fts.run(fact.id, fact.content);
  }
  db.pragma("user_version = 1");
  db.close();
}

describe("migrating a V1 file", () => {
  it("adds the columns a V1 file lacks and keeps every fact", () => {
    const path = join(dir, "v1.db");
    writeV1Store(path, [
      { id: "mem_a", content: "the billing timeout is ninety seconds", invalidated_at: null },
      { id: "mem_b", content: "the cache ttl is five minutes", invalidated_at: "2025-06-01T00:00:00.000Z" },
    ]);

    const service = new MemoryService({ dbPath: path });
    try {
      // The data survived: a migration that dropped facts would be worse than no migration.
      assert.ok(service.store.getNode("mem_a"));
      assert.equal(
        String(service.store.getNode("mem_a")!.content),
        "the billing timeout is ninety seconds",
      );

      const columns = (service.store.db.pragma("table_info(memory_nodes)") as { name: string }[]).map(
        (column) => column.name,
      );
      assert.ok(columns.includes("valid_to"), "valid_to was not added");
      assert.ok(columns.includes("recorded_at"), "recorded_at was not added");
      assert.ok(columns.includes("memory_type"), "memory_type was not added");
      assert.equal(service.store.db.pragma("user_version", { simple: true }), STORAGE_SCHEMA_VERSION);
    } finally {
      service.close();
    }
  });

  it("closes valid_to on an already-invalidated row rather than leaving it open", () => {
    // The half-migrated shape: a V1 row that was invalidated carries only `invalidated_at`. After migration it
    // must ALSO have `valid_to`, or `asOf` would report it as still true while the redirect index says it was
    // replaced -- two sources of truth disagreeing about the same fact.
    const path = join(dir, "v1-invalidated.db");
    writeV1Store(path, [
      { id: "mem_old", content: "the deploy target was staging", invalidated_at: "2025-06-01T00:00:00.000Z" },
    ]);

    const service = new MemoryService({ dbPath: path });
    try {
      const node = service.store.getNode("mem_old")!;
      assert.equal(String(node.valid_to), "2025-06-01T00:00:00.000Z", "valid_to must mirror invalidated_at");
      assert.equal(String(node.invalidated_at), "2025-06-01T00:00:00.000Z");
    } finally {
      service.close();
    }
  });

  it("leaves a live row's valid_to null", () => {
    // The mirror case: an open fact must not acquire a closing time from the migration.
    const path = join(dir, "v1-live.db");
    writeV1Store(path, [{ id: "mem_live", content: "the current timeout is ninety seconds", invalidated_at: null }]);

    const service = new MemoryService({ dbPath: path });
    try {
      assert.equal(service.store.getNode("mem_live")!.valid_to, null);
    } finally {
      service.close();
    }
  });

  it("backfills memory_type to empty rather than guessing a type", () => {
    // The deliberate choice. `typeOf()` reads empty as SEMANTIC, and choosing a real type for a row whose prose
    // nobody re-read would be inventing a lifecycle decision. The empty value also makes "predates typing"
    // visible to an audit.
    const path = join(dir, "v1-type.db");
    writeV1Store(path, [{ id: "mem_typed", content: "a fact from before typing existed", invalidated_at: null }]);

    const service = new MemoryService({ dbPath: path });
    try {
      assert.equal(String(service.store.getNode("mem_typed")!.memory_type), "");
    } finally {
      service.close();
    }
  });

  it("is idempotent: opening twice does not fail or duplicate anything", () => {
    // A migration that only works once is a migration that breaks on the second start, which is every restart.
    const path = join(dir, "v1-twice.db");
    writeV1Store(path, [{ id: "mem_x", content: "a fact", invalidated_at: null }]);

    const first = new MemoryService({ dbPath: path });
    first.close();
    const second = new MemoryService({ dbPath: path });
    try {
      assert.ok(second.store.getNode("mem_x"));
      assert.equal(second.store.db.pragma("user_version", { simple: true }), STORAGE_SCHEMA_VERSION);
      assert.equal(second.allNodesAsNodes().length, 1, "a re-open must not duplicate a row");
    } finally {
      second.close();
    }
  });

  it("keeps the full-text index usable after migration", () => {
    // The migration adds columns and rebuilds indexes; a stale FTS row would make the migrated fact unfindable
    // while `getNode` still returned it, which is the most confusing possible outcome.
    const path = join(dir, "v1-fts.db");
    writeV1Store(path, [{ id: "mem_search", content: "the audit log is kept for thirty days", invalidated_at: null }]);

    const service = new MemoryService({ dbPath: path });
    try {
      const trace = service.query("audit log thirty days", { topK: 5, now: NOW });
      assert.ok(
        trace.ranked.some((entry) => entry.node.id === "mem_search"),
        "a migrated fact must still be findable",
      );
    } finally {
      service.close();
    }
  });
});

describe("refusing a schema it cannot read", () => {
  it("refuses a version newer than this build", () => {
    // Forward compatibility is not attempted: a newer file may have columns with semantics this build would
    // misinterpret, and guessing is worse than refusing.
    const path = join(dir, "future.db");
    const service = new MemoryService({ dbPath: path });
    service.close();

    const db = new Database(path);
    db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION + 1}`);
    db.close();

    assert.throws(() => new MemoryService({ dbPath: path }), /schema|version/i);
  });

  it("accepts a version older than this build and migrates it", () => {
    // The control: refusing everything would pass the test above.
    const path = join(dir, "older.db");
    const service = new MemoryService({ dbPath: path });
    service.upsert({ id: "mem_keep", content: "a fact" });
    service.close();

    const db = new Database(path);
    db.pragma("user_version = 1");
    db.close();

    const migrated = new MemoryService({ dbPath: path });
    try {
      assert.ok(migrated.store.getNode("mem_keep"));
    } finally {
      migrated.close();
    }
  });

  it("reports integrity after a migration rather than leaving it unchecked", () => {
    // A migration is the riskiest write the system performs, so the file must be checked afterwards, not
    // assumed good because the statements did not throw.
    const path = join(dir, "v1-integrity.db");
    writeV1Store(path, [
      { id: "mem_1", content: "first fact", invalidated_at: null },
      { id: "mem_2", content: "second fact", invalidated_at: "2025-05-01T00:00:00.000Z" },
      { id: "mem_3", content: "third fact", invalidated_at: null },
    ]);

    const service = new MemoryService({ dbPath: path });
    try {
      assert.equal(service.store.db.pragma("integrity_check", { simple: true }), "ok");
      assert.equal(service.allNodesAsNodes().length, 3);
    } finally {
      service.close();
    }
  });
});
