import { mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readBoundedFile } from "../ingest/bounded-file.js";
import { databaseFileKey, isPlainDatabaseFile } from "../storage/database-connection.js";
import { loadOrCreateKey } from "../storage/encryption.js";
import { ENCRYPTION_IMPLIED_OPTIONS } from "../storage/encryption-policy.js";
import { eraseFacts, readErasedIds, recordErasedIds } from "../storage/erase.js";
import { copyDatabase } from "../storage/maintenance.js";
import { MemoryService } from "../storage/service.js";
import { planSyncMerge, syncIdentity } from "../storage/sync-merge.js";
import { requireOutsideSyncDir, restoreSyncSnapshot } from "../storage/sync-snapshot.js";

function loadChoices(path: string | undefined): Map<string, "local" | "remote"> {
  const result = new Map<string, "local" | "remote">();
  if (path === undefined) return result;
  const body: unknown = JSON.parse(readBoundedFile(path, 1024 * 1024, "Resolution file exceeds 1 MiB.").toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object mapping conflicts to local or remote.");
  for (const [key, value] of Object.entries(body)) {
    if (value !== "local" && value !== "remote") throw new Error("Every conflict choice must be local or remote.");
    result.set(key, value);
  }
  return result;
}

export async function mergeSnapshots(options: {
  base: string; remote: string; database: string; directory: string; key: Buffer;
  resolutions?: string; receipt?: string; output?: string;
}) {
  const database = resolve(options.database);
  const output = options.output && resolve(options.output);
  await requireOutsideSyncDir(database, options.directory);
  if (output) await requireOutsideSyncDir(output, options.directory);
  const choices = loadChoices(options.resolutions);
  const stage = await mkdtemp(join(dirname(database), ".cortexdb-merge-"));
  const views: MemoryService[] = [];
  try {
    const fileKey = databaseFileKey();
    const sourceKey = isPlainDatabaseFile(database) ? null : fileKey;
    const fieldKey = process.env.CORTEXDB_ENCRYPTION_KEY !== undefined || process.env.CORTEXDB_KEY_FILE !== undefined
      ? loadOrCreateKey(database, process.env, { create: false }).key : undefined;
    const view = (path: string, readonly = true) => {
      const service = new MemoryService({
        dbPath: path, readonly, persistGraph: false, fileKey: isPlainDatabaseFile(path) ? null : fileKey,
        encryptionKey: fieldKey, ...(fieldKey ? ENCRYPTION_IMPLIED_OPTIONS : {}),
      });
      views.push(service);
      return service;
    };

    const basePath = join(stage, "base.db");
    const remotePath = join(stage, "remote.db");
    await restoreSyncSnapshot(options.base, options.directory, basePath, options.key);
    await restoreSyncSnapshot(options.remote, options.directory, remotePath, options.key);
    const base = view(basePath);
    const remote = view(remotePath);
    const workingCopy = output ? join(stage, "local.db") : database;
    if (output) await copyDatabase(database, workingCopy, { sourceFileKey: sourceKey });
    const local = view(workingCopy, !output);
    const identity = syncIdentity(base.store.db);
    if (!identity || syncIdentity(remote.store.db) !== identity || syncIdentity(local.store.db) !== identity) {
      throw new Error("The three databases must descend from the same sync-export project.");
    }
    const head = base.store.db.prepare("SELECT id, hash FROM memory_commits ORDER BY id DESC LIMIT 1")
      .get() as { id: number; hash: string } | undefined;
    if (head && [local, remote].some(({ store }) =>
      !store.db.prepare("SELECT 1 FROM memory_commits WHERE id = ? AND hash = ?").get(head.id, head.hash),
    )) throw new Error("The selected base commit is absent from a replica.");

    const plan = local.store.db.transaction(() =>
      planSyncMerge(base.exportStore(), local.exportStore(), remote.exportStore(), {
        identity, key: options.key, choices, allocated: (id) => local.store.hasAllocatedId(id),
        localErased: readErasedIds(local.store.db), remoteErased: readErasedIds(remote.store.db),
      }),
    )();
    const report = {
      receipt: plan.receipt, node_updates: plan.nodes.length, edge_updates: plan.edges.length,
      erasures: plan.eraseIds.length,
      conflicts: plan.conflicts, unresolved: plan.unresolved,
    };
    if (!output) return report;
    if (options.receipt !== plan.receipt) throw new Error("The merge preview changed. Review a new preview before applying.");
    if (plan.unresolved.length) throw new Error("The merge still contains unresolved conflicts.");
    const { db } = local.store;
    const commit = db.transaction(() => {
      if (plan.eraseIds.length) {
        eraseFacts(db, plan.eraseIds.map((id) => ({ id })), { now: Date.now(), encryptionKey: fieldKey });
        recordErasedIds(db, plan.eraseIds);
      }
      return local.applyReplicaChanges(plan.nodes, plan.edges);
    }).immediate();
    if (plan.eraseIds.length) db.exec("VACUUM");
    await copyDatabase(workingCopy, output, { sourceFileKey: sourceKey });
    return { ...report, commit, database: output };
  } finally {
    for (const view of views.reverse()) view.close();
    await rm(stage, { recursive: true, force: true });
  }
}
