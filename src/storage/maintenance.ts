/** File-level operations stay outside the service so a damaged database can be inspected read-only. */
import { constants, copyFileSync, existsSync, lstatSync } from "node:fs";
import { databaseFileKey, rekeyDatabaseCopy, openDatabase, requireEncryptedDatabase } from "./database-connection.js";
import type { ExportDocument } from "./portability.js";
import { readErasedIds } from "./erase.js";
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
      if (issues.length > 0) return { ok: false, schemaVersion, issues };

      if ((db.pragma("foreign_key_check") as unknown[]).length > 0) issues.push("Foreign key check failed");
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
      return { ok: issues.length === 0, schemaVersion, issues };
    })();
  } finally {
    db.close();
  }
}

export function importCollisions(database: string, document: ExportDocument): Set<string> {
  if (!existsSync(database)) return new Set();
  const reader = openDatabase(database, { readonly: true, fileMustExist: true });
  try {
    const get = reader.prepare("SELECT 1 FROM memory_nodes WHERE id = ?");
    return reader.transaction(() => {
      const erased = readErasedIds(reader);
      return new Set(document.nodes.filter(({ id }) => erased.has(id) || get.get(id)).map(({ id }) => id));
    })();
  } finally {
    reader.close();
  }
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
    await link(temporary, destination);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
