import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { mergeSnapshots } from "../src/cli/sync-merge-command.js";
import { eraseFacts, readErasedIds } from "../src/storage/erase.js";
import { snapshotName } from "../src/storage/backup-retention.js";
import { copyDatabase, importCollisions } from "../src/storage/maintenance.js";
import { MemoryService } from "../src/storage/service.js";
import { makeNode } from "../src/engine/node.js";
import { buildExport, type ExportedEdge } from "../src/storage/portability.js";
import { planSyncMerge } from "../src/storage/sync-merge.js";
import { exportSyncSnapshot, initializeSyncKey, migrateSyncBackups, restoreSyncSnapshot, syncKey } from "../src/storage/sync-snapshot.js";

test("binds merge choices to concurrent changes, policy edits, and unavailable endpoints", () => {
  const node = (id: string, content: string, is_guardrail = false) => makeNode({ id, content, is_guardrail });
  const doc = (nodes: ReturnType<typeof node>[], edges: ExportedEdge[] = []) => {
    const document = buildExport(nodes, [], { exportedAt: "2026-12-12T00:00:00.000Z", generator: "fixture" });
    return { ...document, edges, counts: { ...document.counts, edges: edges.length } };
  };
  const baseline = doc([node("a", "Original"), node("gone", "Original"), node("rule", "Original policy", true)]);
  const local = doc([node("a", "Local change"), node("gone", "Still here"), node("rule", "Original policy", true)]);
  const blockedEdge = { from: "a", to: "reserved", kind: "SUPPORTS", weight: 1, coactivation_count: 0 };
  const validEdge = { ...blockedEdge, to: "new" };
  const remote = doc([
    node("a", "Remote change"), node("rule", "Revised policy", true), node("reserved", "Already used"), node("new", "Added"),
  ], [blockedEdge, validEdge]);
  const options = { identity: "fixture", key: randomBytes(32), allocated: (id: string) => id === "reserved" };
  const unresolved = planSyncMerge(baseline, local, remote, { ...options, choices: new Map() });
  const blockedKey = 'edge:["a","reserved","SUPPORTS"]';
  assert.deepEqual(unresolved.unresolved, ["node:a", "node:gone", "node:reserved", "node:rule", blockedKey]);
  const choices = new Map([
    ["node:a", "remote"], ["node:gone", "local"], ["node:reserved", "local"],
    ["node:rule", "local"], [blockedKey, "local"],
  ] as const);
  const merged = planSyncMerge(baseline, local, remote, { ...options, choices });
  assert.notEqual(merged.receipt, unresolved.receipt);
  assert.deepEqual(merged.unresolved, []);
  assert.deepEqual(merged.nodes.map(({ id, content }) => [id, content]), [["a", "Remote change"], ["new", "Added"]]);
  assert.deepEqual(merged.edges, [validEdge]);
  assert.throws(() => planSyncMerge(baseline, local, remote, {
    ...options, choices: new Map([["node:unknown", "local"]]),
  }), /Preview the merge again/);
});

test("merges an explicitly reviewed privacy erasure into a separate replica", async () => {
  const root = await mkdtemp(join(tmpdir(), "cortexdb-sync-test-"));
  const directory = join(root, "shared");
  const database = join(root, "local.db");
  const remoteFile = join(root, "remote.db");
  const output = join(root, "merged.db");
  const resolutions = join(root, "choices.json");
  const key = randomBytes(32);
  const id = "mem_shared_preference";
  try {
    await mkdir(directory);
    const source = new MemoryService({ dbPath: database });
    try {
      source.upsert({ id, content: "The sample dashboard is blue." });
    } finally {
      source.close();
    }
    const base = basename(await exportSyncSnapshot(database, directory, key));
    await restoreSyncSnapshot(base, directory, remoteFile, key);
    const replica = new MemoryService({ dbPath: remoteFile });
    try {
      eraseFacts(replica.store.db, [{ id }]);
    } finally {
      replica.close();
    }

    const remote = basename(await exportSyncSnapshot(remoteFile, directory, key));
    const options = { base, remote, database, directory, key };
    const pending = await mergeSnapshots(options);
    assert.deepEqual(pending.unresolved, [`erase:${id}`]);
    await assert.rejects(mergeSnapshots({ ...options, output, receipt: pending.receipt }), /unresolved/);

    await writeFile(resolutions, JSON.stringify({ [`erase:${id}`]: "remote" }));
    const plan = await mergeSnapshots({ ...options, resolutions });
    await mergeSnapshots({ ...options, resolutions, output, receipt: plan.receipt });

    const merged = new MemoryService({ dbPath: output });
    const unchanged = new MemoryService({ dbPath: database });
    try {
      assert.equal(merged.store.getNode(id), undefined);
      assert.ok(readErasedIds(merged.store.db).has(id));
      assert.ok(unchanged.store.getNode(id));
      const staleExport = unchanged.exportStore();
      assert.deepEqual(importCollisions(output, staleExport), new Set([id]));
      assert.deepEqual(merged.importStore(staleExport, { onCollision: "replace" }), {
        inserted: 0, skipped: 1, edges: 0,
      });
    } finally {
      merged.close();
      unchanged.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("backup migration plans, creates, and authenticates a reusable encrypted snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "cortexdb-migration-test-"));
  const directory = join(root, "shared");
  const database = join(root, "memory.db");
  const keyPath = join(root, "sync.key");
  try {
    await mkdir(directory);
    await initializeSyncKey(keyPath);
    await assert.rejects(initializeSyncKey(keyPath), /EEXIST/);
    const key = await syncKey(keyPath);
    const store = new MemoryService({ dbPath: database });
    try {
      store.upsert({ content: "This memory is included in the archived backup." });
    } finally {
      store.close();
    }
    const backup = join(root, snapshotName(database, Date.now()));
    await copyDatabase(database, backup);
    const paths: string[] = [];
    const scan = (preview: boolean) => migrateSyncBackups(database, directory, key, preview, ({ snapshot }) => {
      if (snapshot) paths.push(snapshot);
    });
    assert.equal((await scan(true)).planned, 1);
    assert.equal((await scan(false)).created, 1);
    assert.equal((await scan(false)).present, 1);
    assert.equal(new Set(paths).size, 1);
    const bytes = await readFile(paths[0]);
    assert.equal(bytes.includes("This memory is included"), false);
    const restored = join(root, "restored.db");
    await assert.rejects(restoreSyncSnapshot(basename(paths[0]), directory, restored, randomBytes(32)));
    await restoreSyncSnapshot(basename(paths[0]), directory, restored, key);
    const replica = new MemoryService({ dbPath: restored, readonly: true });
    try {
      assert.equal(replica.exportStore().nodes[0].content, "This memory is included in the archived backup.");
    } finally {
      replica.close();
    }
    await writeFile(backup + "-wal", "open-sidecar-fixture");
    assert.equal((await scan(true)).failed, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid keys and unauthenticated snapshots leave no restored database or staging files", async t => {
  const root = await mkdtemp(join(tmpdir(), "cortex-sync-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "sync");
  await mkdir(directory);
  const keyPath = join(root, "key");
  await assert.rejects(syncKey(directory), /regular file/);
  for (const size of [0, 31, 33]) {
    await writeFile(keyPath, randomBytes(size));
    await assert.rejects(syncKey(keyPath), /32 raw/);
  }
  await rm(keyPath);
  await initializeSyncKey(keyPath);
  const key = await syncKey(keyPath);
  await assert.rejects(initializeSyncKey(keyPath), { code: "EEXIST" });
  assert.deepEqual(await syncKey(keyPath), key);

  const dbPath = join(root, "data.db");
  const service = new MemoryService({ dbPath });
  try { service.upsert({ content: "Quartz archive" }); } finally { service.close(); }
  await assert.rejects(exportSyncSnapshot(dbPath, directory, key, {
    filename: "../invalid", verifySource: async () => {},
  }), /historical snapshot filename/);
  const source = await exportSyncSnapshot(dbPath, directory, key);
  const name = basename(source);
  const destination = join(root, "restored.db");
  await assert.rejects(restoreSyncSnapshot("../" + name, directory, destination, key), /filename/);
  await assert.rejects(restoreSyncSnapshot(name, directory, join(directory, "data.db"), key), /outside/);
  await assert.rejects(restoreSyncSnapshot(name, directory, destination, randomBytes(32)));
  const original = await readFile(source);
  const badTag = Buffer.from(original);
  badTag[badTag.length - 1] ^= 1;
  for (const damaged of [Buffer.alloc(8), Buffer.alloc(60), badTag]) {
    await writeFile(source, damaged);
    await assert.rejects(restoreSyncSnapshot(name, directory, destination, key));
    assert.deepEqual((await readdir(root)).filter(f => f.startsWith(".cortexdb-") || f.startsWith("restored")), []);
  }
  await writeFile(source, original);
  await restoreSyncSnapshot(name, directory, destination, key);
  const before = await readFile(destination);
  await assert.rejects(restoreSyncSnapshot(name, directory, destination, key));
  assert.deepEqual(await readFile(destination), before);
});
