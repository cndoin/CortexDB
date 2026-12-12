import { setTimeout } from "node:timers/promises";
import { databaseFileKey, isPlainDatabaseFile, openDatabase } from "../storage/database-connection.js";
import { ensureSyncIdentity, readSyncRevision } from "../storage/sync-merge.js";
import { exportSyncSnapshot, requireOutsideSyncDir } from "../storage/sync-snapshot.js";

export async function watchSyncExports(options: {
  database: string; directory: string; key: Buffer; intervalMs: number;
  once: boolean; signal: AbortSignal; publish: (message: object) => void;
}) {
  await requireOutsideSyncDir(options.database, options.directory);
  const fileKey = isPlainDatabaseFile(options.database) ? null : databaseFileKey();
  const bootstrap = openDatabase(options.database, { fileMustExist: true }, fileKey);
  try {
    if (!bootstrap.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_nodes' AND type='table'").get()) {
      throw new Error("Expected a CortexDB database.");
    }
    ensureSyncIdentity(bootstrap);
  } finally {
    bootstrap.close();
  }

  const reader = openDatabase(options.database, { readonly: true, fileMustExist: true }, fileKey);
  try {
    let last: number | undefined;
    while (!options.signal.aborted) {
      try {
        const revision = readSyncRevision(reader);
        if (revision !== last) {
          const snapshot = await exportSyncSnapshot(options.database, options.directory, options.key);
          last = revision;
          options.publish({ event: "published", revision, snapshot });
        }
      } catch (error) {
        if (options.once) throw error;
        options.publish({ event: "retry", reason: error instanceof Error ? error.message : "Snapshot export failed." });
      }
      if (options.once || options.signal.aborted) break;
      try {
        await setTimeout(options.intervalMs, undefined, { signal: options.signal });
      } catch (error) {
        if (!options.signal.aborted) throw error;
      }
    }
  } finally {
    reader.close();
  }
}
