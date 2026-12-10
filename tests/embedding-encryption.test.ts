import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { packVector, type Embedder } from "../src/engine/embedder.js";
import { MemoryService } from "../src/storage/service.js";
import { Store, STORAGE_SCHEMA_VERSION } from "../src/storage/store.js";
import { openDatabaseForRotation } from "../src/storage/rotation-cli.js";
import { prepareEmbeddingEncryption } from "../src/storage/embedding-encryption.js";
import { HANDLERS } from "../src/mcp/handlers.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cortexdb-vector-seal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, path: join(root, "cache.db"), key: randomBytes(32) };
}

const entry = (key: string, vector: Buffer = randomBytes(256)) => ({ key, model: "test", dimensions: vector.length / 4, vector });

test("cached vectors are authenticated independently and reopening requires the right key", (t) => {
  const { path, key } = fixture(t);
  const store = new Store({ path, encryptionKey: key });
  try {
    const a = entry("a");
    const b = entry("b", a.vector);
    store.saveEmbeddings([a, b]);
    const rows = store.db.prepare("SELECT vector, encrypted FROM memory_embeddings ORDER BY key").all() as
      { vector: Buffer; encrypted: number }[];
    assert.deepEqual(rows.map(({ encrypted }) => encrypted), [1, 1]);
    assert.ok(!rows[0].vector.includes(a.vector));
    assert.notDeepEqual(rows[0].vector, rows[1].vector);
    assert.deepEqual(store.loadEmbeddings(["a", "b"]), new Map([["a", a.vector], ["b", b.vector]]));
    store.db.prepare("UPDATE memory_embeddings SET vector = ? WHERE key = 'b'").run(rows[0].vector);
    assert.throws(() => store.loadEmbeddings(["b"]), /authenticate/i);
    store.clearEmbeddings();
  } finally {
    store.close();
  }
  assert.throws(() => new Store({ path }), /no key was supplied/);
  assert.throws(() => new Store({ path, encryptionKey: randomBytes(32) }), /cannot authenticate/);
});

test("the compiled CLI seals a v2 cache and purges live and deleted vector bytes from SQLite and WAL", (t) => {
  const { path, key } = fixture(t);
  const plain = new Store({ path });
  const historical = entry("historical");
  const current = entry("current");
  try {
    plain.db.exec(`
      DROP TRIGGER seal_embedding_insert;
      DROP TRIGGER seal_embedding_update;
      DROP TABLE memory_embedding_security;
      ALTER TABLE memory_embeddings DROP COLUMN encrypted;
      PRAGMA user_version = 2;
    `);
    plain.db.pragma("secure_delete = OFF");
    const insert = plain.db.prepare("INSERT INTO memory_embeddings VALUES (?, ?, ?, ?, 'now')");
    for (const row of [historical, current]) insert.run(row.key, row.model, row.dimensions, row.vector);
    plain.db.prepare("DELETE FROM memory_embeddings WHERE key = ?").run(historical.key);
    plain.db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    plain.close();
  }
  for (const row of [current, historical]) assert.ok(readFileSync(path).includes(row.vector.subarray(32, 96)));
  const env = { ...process.env, CORTEXDB_ENCRYPTION_KEY: key.toString("hex") };
  const run = spawnSync(process.execPath, ["dist/cli.js", "db-seal-vectors", "--db", path], { encoding: "utf8", env });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { rows: 1, encrypted: true });
  const sealed = new Store({ path, readonly: true, encryptionKey: key });
  try {
    assert.equal(sealed.db.pragma("user_version", { simple: true }), STORAGE_SCHEMA_VERSION);
    assert.deepEqual(sealed.loadEmbeddings(["current"]), new Map([["current", current.vector]]));
    for (const file of [path, path + "-wal", path + "-journal"]) {
      if (!existsSync(file)) continue;
      const disk = readFileSync(file);
      for (const row of [current, historical]) assert.ok(!disk.includes(row.vector.subarray(32, 96)), file);
    }
  } finally {
    sealed.close();
  }
});

test("an active WAL reader leaves a recoverable migration that requires a writable reopen", (t) => {
  const { path, key } = fixture(t);
  const owner = new Store({ path });
  const snapshot = new Database(path, { readonly: true });
  try {
    owner.saveEmbeddings([entry("pending")]);
    snapshot.exec("BEGIN");
    assert.equal(snapshot.prepare("SELECT COUNT(*) FROM memory_embeddings").pluck().get(), 1);
    owner.db.pragma("busy_timeout = 0");
    assert.throws(() => prepareEmbeddingEncryption(owner.db, key, true), /other database connections|locked/i);
    assert.equal(owner.db.prepare("SELECT scrub_pending FROM memory_embedding_security").pluck().get(), 1);
    assert.throws(() => new Store({ path, readonly: true, encryptionKey: key }), /writable open/);
  } finally {
    snapshot.close();
    owner.close();
  }
  const resume = new Store({ path, encryptionKey: key });
  try {
    assert.equal(resume.db.prepare("SELECT scrub_pending FROM memory_embedding_security").pluck().get(), 0);
    assert.equal(resume.loadEmbeddings(["pending"]).size, 1);
  } finally {
    resume.close();
  }
});

test("existing plaintext writers cannot add cache entries once another connection seals the file", (t) => {
  const { path, key } = fixture(t);
  const old = new Store({ path });
  try {
    const protectedStore = new Store({ path, encryptionKey: key });
    try {
      assert.throws(() => old.saveEmbeddings([entry("old")]), /no key was supplied/);
      assert.throws(() => old.db.prepare(
        "INSERT INTO memory_embeddings (key, model, dimensions, vector, created_at) VALUES (?, 'legacy', 1, ?, 'now')",
      ).run("direct", Buffer.alloc(4)), /requires encryption/);
      assert.equal(protectedStore.embeddingStats().total, 0);
    } finally {
      protectedStore.close();
    }
  } finally {
    old.close();
  }
});

test("rotation preserves warm cache and rollback history and blocks a writer using an outdated key", async (t) => {
  const { path, key, root } = fixture(t);
  const options = { dbPath: path, fullTextIndex: false, redactLedgerContent: true, encryptionKey: key };
  const first = new MemoryService(options);
  const embedder: Embedder = {
    model: "fixture", dimensions: 2, isNeural: true,
    embed: async (texts) => texts.map(() => new Float32Array([1, 0])),
  };
  let edit: number;
  try {
    first.upsert({ id: "fact", content: "The regional database uses SQLite." });
    edit = first.upsert({ id: "fact", content: "The regional database uses PostgreSQL." }).commit.id;
    assert.deepEqual(await first.useEmbedder(embedder), { computed: 1, cached: 0 });
    const env = { CORTEXDB_ENCRYPTION_KEY: key.toString("hex") };
    const before = first.store.db.prepare("SELECT vector FROM memory_embeddings").pluck().get();
    const preview = await openDatabaseForRotation(path, { env, dryRun: true });
    assert.equal(preview.report?.embeddings, 1);
    assert.equal(preview.report?.history, 1);
    assert.deepEqual(first.store.db.prepare("SELECT vector FROM memory_embeddings").pluck().get(), before);
    const rotated = await openDatabaseForRotation(path, { env });
    assert.equal(rotated.ok, true, rotated.error);
    assert.ok(rotated.newKeyFile?.startsWith(root));
    assert.notDeepEqual(first.store.db.prepare("SELECT vector FROM memory_embeddings").pluck().get(), before);
    assert.throws(() => first.store.saveEmbeddings([entry("stale", packVector(new Float32Array([1, 0])))]), /cannot authenticate/);
    const service = new MemoryService({ ...options, encryptionKey: readFileSync(rotated.newKeyFile!) });
    try {
      assert.deepEqual(await service.useEmbedder({
        ...embedder, embed: async (texts) => {
          assert.deepEqual(texts, ["regional database"], "cached documents should not be re-encoded");
          return embedder.embed(texts);
        },
      }), { computed: 0, cached: 1 });
      assert.equal((await service.queryAsync("regional database")).ranked[0]?.node.id, "fact");
      service.rollback(edit);
      assert.equal(service.store.getNode("fact")?.content, "The regional database uses SQLite.");
    } finally {
      service.close();
    }
  } finally {
    first.close();
  }
});

test("erasure removes current and historical neural cache entries and refreshes encrypted search", async (t) => {
  const { path, key } = fixture(t);
  const service = new MemoryService({
    dbPath: path, encryptionKey: key, fullTextIndex: false, redactLedgerContent: true,
  });
  const embedder: Embedder = {
    model: "erase-fixture", dimensions: 2, isNeural: true,
    embed: async (texts) => texts.map(() => new Float32Array([1, 0])),
  };
  try {
    service.upsert({ id: "fact", content: "The billing database uses SQLite." });
    await service.useEmbedder(embedder);
    service.upsert({ id: "fact", content: "The billing database uses PostgreSQL." });
    await service.useEmbedder(embedder);
    assert.equal(service.store.embeddingStats().total, 2);
    assert.equal((await service.queryAsync("billing database")).ranked[0]?.node.id, "fact");
    await HANDLERS.memory_manage({ op: "erase", id: "fact", confirm: true }, { service, now: Date.now() });
    assert.equal(service.store.embeddingStats().total, 0);
    assert.equal((await service.queryAsync("billing database")).ranked.length, 0);
  } finally {
    service.close();
  }
});
