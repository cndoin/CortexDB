/** File-level operations stay outside the service so a damaged database can be inspected read-only. */
import { constants, copyFileSync, existsSync, lstatSync } from "node:fs";
import { databaseFileKey, rekeyDatabaseCopy, openDatabase, requireEncryptedDatabase } from "./database-connection.js";
import type { ExportDocument } from "./portability.js";
import { readErasedIds } from "./erase.js";
import { ftsContent, STORAGE_SCHEMA_VERSION, validWriteReceipt, validRollbackOperation, validReceiptOperation } from "./store.js";
import { isEncrypted } from "./encryption.js";
import { chmod, link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export function inspectDatabase(path: string, fileKey?: Buffer | null) {
  const db = openDatabase(resolve(path), { fileMustExist: true, readonly: true }, fileKey);
  try {
    return db.transaction(() => {
      const schemaVersion = db.pragma("user_version", { simple: true }) as number;
      const issues: string[] = [];
      const integrity = db.pragma("integrity_check(25)") as { integrity_check: string }[];
      for (const row of integrity) {
        if (row.integrity_check !== "ok") issues.push(row.integrity_check);
      }

      // FOUR REQUIRED TABLES, NOT FIVE. `memory_fts` is created by the schema but is removable by `fullTextIndex:false`,
      // so counting it as required made a legitimately FTS-free database fail its own integrity check. Found by running
      // `db-check` against a database that `--encrypt` had sealed, which is now the intended shape of an encrypted file.
      const tables = db.prepare(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('memory_nodes','memory_edges','memory_commits','commit_ops')"
      ).get() as { count: number };
      if (tables.count !== 4) issues.push("CortexDB schema is missing required tables");
      // Version 2 introduced the reservation/idempotency ledgers; version 3
      // introduced embedding security. The v2/v3 fast-path migrations do not
      // reconstruct missing ledgers. A missing table/trigger can break retries
      // or permit reuse of a rolled-back ID even after migration.
      if (schemaVersion > STORAGE_SCHEMA_VERSION) {
        issues.push("CortexDB schema is newer than this version supports");
      } else if (schemaVersion >= 2) {
        const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
        const required = ["memory_ids", "memory_write_requests", "memory_embeddings"];
        if (schemaVersion >= 3) required.push("memory_embedding_security");
        for (const name of required) {
          if (!hasTable.get(name)) issues.push(`CortexDB schema is missing required table ${name}`);
        }
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='reserve_memory_id' AND tbl_name='memory_nodes'").get()) {
          issues.push("CortexDB schema is missing the memory ID reservation trigger");
        }
        if (issues.length === 0 && db.prepare(`
          SELECT 1 FROM memory_nodes n WHERE NOT EXISTS (SELECT 1 FROM memory_ids r WHERE r.id=n.id)
          UNION ALL
          SELECT 1 FROM commit_ops o WHERE o.target_kind='node'
            AND NOT (o.target_id LIKE 'bulk:%' AND o.before_json IS NULL AND o.after_json IS NULL)
            AND NOT EXISTS (SELECT 1 FROM memory_ids r WHERE r.id=o.target_id)
          LIMIT 1
        `).get()) issues.push("Memory ID reservation ledger is incomplete");
        if (issues.length === 0) {
          // The replay path spreads this JSON into the returned receipt. Valid
          // JSON with the wrong types is as corrupt as malformed JSON, and
          // must not be copied into a falsely healthy backup.
          db.function("cortexdb_valid_write_receipt", { deterministic: true }, (value: string) =>
            Number(validWriteReceipt(value)));
          db.function("cortexdb_valid_receipt_operation", { deterministic: true }, (
            commitId: number, kind: string, op: string, target: string, after: string | null,
          ) => Number(validReceiptOperation(commitId, kind, op, target, after)));
          if (db.prepare(`
            SELECT 1 FROM memory_write_requests r
            LEFT JOIN memory_commits c ON c.id=r.commit_id
            LEFT JOIN commit_ops o ON o.commit_id=r.commit_id AND o.seq=0
            WHERE cortexdb_valid_write_receipt(r.result_json)=0
               OR c.message IS NULL OR c.message NOT LIKE 'upsert %'
               OR (SELECT COUNT(*) FROM commit_ops q WHERE q.commit_id=r.commit_id AND q.seq=0)<>1
               OR cortexdb_valid_receipt_operation(r.commit_id,o.target_kind,o.op,o.target_id,o.after_json)=0
            LIMIT 1
          `).get()) issues.push("Idempotent write receipt is invalid");
        }
      }
      if (issues.length > 0) return { ok: false, schemaVersion, issues };

      if ((db.pragma("foreign_key_check") as unknown[]).length > 0) issues.push("Foreign key check failed");
      // A tombstone is legitimate history, but any live row carrying an erased
      // ID violates the irreversible privacy contract. Do not copy such data
      // into another "healthy" snapshot.
      const explicitErasureLedger = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_erased_ids'").get();
      if ((explicitErasureLedger && db.prepare(`
            SELECT 1 FROM memory_erased_ids e JOIN memory_nodes n ON n.id=e.id LIMIT 1
          `).get()) || db.prepare(`
            SELECT 1 FROM commit_ops o JOIN memory_nodes n ON n.id=o.target_id
            WHERE o.target_kind='node' AND (o.before_json='{"erased":true}' OR o.after_json='{"erased":true}') LIMIT 1
          `).get()) issues.push("An erased memory ID has a live row");
      // Only when the index exists. Absent is a legitimate configuration now, not damage.
      const hasFts =
        (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='memory_fts'").get() as { n: number })
          .n > 0;
      if (hasFts) {
        const fts = db.prepare(`
          SELECT COUNT(*) AS total, COUNT(DISTINCT id) AS unique_ids,
                 (SELECT COUNT(*) FROM memory_nodes) AS nodes FROM memory_fts
        `).get() as { total: number; unique_ids: number; nodes: number };
        if (fts.total !== fts.nodes || fts.unique_ids !== fts.nodes) {
          issues.push("A memory has missing or duplicate FTS entries");
        }
        if (db.prepare(`
          SELECT 1 FROM memory_fts f LEFT JOIN memory_nodes n ON n.id = f.id
          WHERE n.id IS NULL LIMIT 1
        `).get()) issues.push("FTS contains an orphaned entry");
        // A structurally valid FTS5 table can still contain stale or swapped
        // text while its row count and ID set agree. Compare its stored content
        // to the exact transformation used by the writer. Do not decrypt fact
        // text during a file-level integrity check or expose it in the report.
        // Ciphertext in an indexed store is outside this plain-content check.
        if (schemaVersion === STORAGE_SCHEMA_VERSION) {
          db.function("cortexdb_expected_fts", { deterministic: true }, (content: string) =>
            isEncrypted(content) ? null : ftsContent(content));
          if (db.prepare(`
            SELECT 1 FROM memory_fts f JOIN memory_nodes n ON n.id = f.id
            WHERE cortexdb_expected_fts(n.content) IS NOT NULL
              AND f.content IS NOT cortexdb_expected_fts(n.content)
            LIMIT 1
          `).get()) issues.push("FTS content does not match the source facts");
        }
      }
      if (db.prepare(`
        SELECT 1 FROM (
          SELECT id, parent_id, LAG(id) OVER (ORDER BY id) AS previous FROM memory_commits
        ) WHERE parent_id IS NOT previous LIMIT 1
      `).get()) issues.push("Commit parent chain is inconsistent");
      if (db.prepare(`
        SELECT 1 FROM commit_ops GROUP BY commit_id
        HAVING MIN(seq) != 0 OR MAX(seq) != COUNT(*) - 1 OR COUNT(DISTINCT seq) != COUNT(*)
        LIMIT 1
      `).get()) issues.push("Commit operation sequence is inconsistent");
      if (db.prepare(`
        SELECT 1 FROM commit_ops
        WHERE (before_json IS NOT NULL AND NOT json_valid(before_json))
           OR (after_json IS NOT NULL AND NOT json_valid(after_json))
        LIMIT 1
      `).get()) issues.push("Commit operation contains invalid JSON");
      const commitColumns = new Set((db.pragma("table_info(memory_commits)") as { name: string }[]).map((column) => column.name));
      if (schemaVersion >= 2 && (!commitColumns.has("rollback_format") || !commitColumns.has("reverted"))) {
        issues.push("Commit rollback metadata is missing");
      }
      if (commitColumns.has("rollback_format") && commitColumns.has("reverted") &&
          db.prepare("SELECT 1 FROM memory_commits WHERE rollback_format NOT IN (1,2) OR reverted NOT IN (0,1) LIMIT 1").get()) {
        issues.push("Commit rollback format or state is invalid");
      }
      if (commitColumns.has("rollback_format")) {
        db.function("cortexdb_valid_rollback_op", { deterministic: true }, (
          op: string, kind: string, target: string, before: string | null, after: string | null,
        ) => Number(validRollbackOperation(op, kind, target, before, after)));
        if (db.prepare(`
          SELECT 1 FROM commit_ops o JOIN memory_commits c ON o.commit_id=c.id
          WHERE c.rollback_format=2
            AND cortexdb_valid_rollback_op(o.op,o.target_kind,o.target_id,o.before_json,o.after_json)=0 LIMIT 1
        `).get()) issues.push("Commit operation rollback image is inconsistent");
      }
      return { ok: issues.length === 0, schemaVersion, issues };
    })();
  } finally {
    db.close();
  }
}

export function importCollisionDetails(database: string, document: ExportDocument): {
  collisions: Set<string>; blocked: Set<string>;
} {
  if (!existsSync(database)) return { collisions: new Set(), blocked: new Set() };
  const reader = openDatabase(database, { readonly: true, fileMustExist: true });
  try {
    return reader.transaction(() => {
      const erased = readErasedIds(reader);
      const hasIdLedger = reader.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_ids'").get();
      const live = reader.prepare("SELECT 1 FROM memory_nodes WHERE id = ?");
      // A dry-run opens read-only, so it cannot perform MIGRATE_V1. For
      // pre-ledger stores use the same historical reservation rule as migration.
      const reserved = hasIdLedger
        ? reader.prepare("SELECT 1 FROM memory_ids WHERE id = ?")
        : reader.prepare(`SELECT 1 FROM commit_ops
            WHERE target_kind = 'node' AND target_id = ?
            AND NOT (target_id LIKE 'bulk:%' AND before_json IS NULL AND after_json IS NULL)
            LIMIT 1`);
      const collisions = new Set<string>();
      const blocked = new Set<string>();
      for (const { id } of document.nodes) {
        const exists = live.get(id) !== undefined;
        if (erased.has(id) || (!exists && reserved.get(id))) blocked.add(id);
        if (exists || blocked.has(id)) collisions.add(id);
      }
      return { collisions, blocked };
    })();
  } finally {
    reader.close();
  }
}

export function importCollisions(database: string, document: ExportDocument): Set<string> {
  return importCollisionDetails(database, document).collisions;
}

export function checkpointDatabase(path: string) {
  const db = openDatabase(resolve(path), { fileMustExist: true });
  try {
    const [status] = db.pragma("wal_checkpoint(PASSIVE)") as {
      busy: number; log: number; checkpointed: number;
    }[];
    return status;
  } finally {
    db.close();
  }
}

async function requireAbsent(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Destination already exists: ${path}`);
}

function copyFrozenEncryptedDatabase(path: string, copy: string, key: Buffer): void {
  const source = openDatabase(path, { fileMustExist: true }, key);
  try {
    const [checkpoint] = source.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
    if (checkpoint?.busy) throw new Error("Encrypted backup needs a complete checkpoint. Close active readers and retry.");
    source.exec("BEGIN IMMEDIATE");
    // A writer could commit between truncation and BEGIN. Once the lock is held,
    // reject any pending journal rather than copying an incomplete main file.
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = lstatSync(path + suffix, { throwIfNoEntry: false });
      if (sidecar && (!sidecar.isFile() || sidecar.size > 0)) {
        throw new Error("Encrypted backup found pending journal data. Close other writers and retry.");
      }
    }
    copyFileSync(path, copy, constants.COPYFILE_EXCL);
  } finally {
    if (source.inTransaction) source.exec("ROLLBACK");
    source.close();
  }
}

/** Publish only a complete, checked SQLite snapshot, never overwrite a destination. */
export async function copyDatabase(
  sourcePath: string, destinationPath: string,
  options: { sourceFileKey?: Buffer | null; destinationFileKey?: Buffer | null } = {},
): Promise<void> {
  const key = options.sourceFileKey === undefined ? databaseFileKey() : options.sourceFileKey;
  const destinationKey = options.destinationFileKey === undefined ? key : options.destinationFileKey;
  if (key && !destinationKey) throw new Error("An encrypted source requires an encrypted destination.");
  const destination = resolve(destinationPath);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) await requireAbsent(destination + suffix);

  const stage = await mkdtemp(join(dirname(destination), ".cortexdb-"));
  const temporary = join(stage, "snapshot.db");
  try {
    const source = resolve(sourcePath);
    if (key) {
      copyFrozenEncryptedDatabase(source, temporary, key);
    } else {
      const reader = openDatabase(source, { fileMustExist: true, readonly: true }, null);
      try {
        await reader.backup(temporary);
      } finally {
        reader.close();
      }
    }

    const snapshot = openDatabase(temporary, { fileMustExist: true }, key);
    try {
      snapshot.pragma("journal_mode = DELETE");
    } finally {
      snapshot.close();
    }
    if (destinationKey && (!key || !destinationKey.equals(key))) rekeyDatabaseCopy(temporary, key, destinationKey);
    if (destinationKey) requireEncryptedDatabase(temporary);
    const result = inspectDatabase(temporary, destinationKey);
    if (!result.ok) throw new Error(`Snapshot failed integrity checks: ${result.issues.join(", ")}`);
    await chmod(temporary, 0o600);
    const descriptor = await open(temporary, "r+");
    try {
      await descriptor.sync();
    } finally {
      await descriptor.close();
    }
    // The stage is on the same filesystem. A hard link publishes atomically and fails if
    // another process created the target in the meantime.
    for (const suffix of ["-wal", "-shm", "-journal"]) await requireAbsent(destination + suffix);
    await link(temporary, destination);
    // File sync alone protects the inode, not the newly published directory
    // entry. A rotating backup must not prune older copies before the directory
    // entry has been flushed on Linux. Directory fsync support differs by
    // platform/filesystem; retain the existing atomic publication on other
    // hosts rather than promising unvalidated power-loss persistence.
    if (process.platform === "linux") {
      try {
        const directory = await open(dirname(destination), "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } catch {
        // The complete file was published, but durability is not confirmed.
        // Never delete a path that another process might now own; callers
        // that rotate refuse to prune when this operation reports failure.
        throw new Error("Snapshot was published but its directory could not be synchronized; verify the destination before retrying.");
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
