/** File-level operations stay outside the service so a damaged database can be inspected read-only. */
import Database from "better-sqlite3";
import { chmod, link, lstat, mkdtemp, open, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export function inspectDatabase(path: string) {
  const db = new Database(resolve(path), { fileMustExist: true, readonly: true });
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

export function checkpointDatabase(path: string) {
  const db = new Database(resolve(path), { fileMustExist: true });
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

/** Publish only a complete, checked SQLite snapshot, never overwrite a destination. */
export async function copyDatabase(sourcePath: string, destinationPath: string): Promise<void> {
  const destination = resolve(destinationPath);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) await requireAbsent(destination + suffix);

  const stage = await mkdtemp(join(dirname(destination), ".cortexdb-"));
  const temporary = join(stage, "snapshot.db");
  try {
    const source = new Database(resolve(sourcePath), { fileMustExist: true, readonly: true });
    try {
      await source.backup(temporary);
    } finally {
      source.close();
    }

    const snapshot = new Database(temporary, { fileMustExist: true });
    try {
      snapshot.pragma("journal_mode = DELETE");
    } finally {
      snapshot.close();
    }
    const result = inspectDatabase(temporary);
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
