import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Database } from "better-sqlite3";
import { decryptText } from "./encryption.js";

export const EMBEDDING_SECURITY_SCHEMA = `
  ALTER TABLE memory_embeddings ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0 CHECK (encrypted IN (0, 1));
  CREATE TABLE memory_embedding_security (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    key_check BLOB NOT NULL,
    scrub_pending INTEGER NOT NULL CHECK (scrub_pending IN (0, 1))
  );
  CREATE TRIGGER seal_embedding_insert BEFORE INSERT ON memory_embeddings
    WHEN NEW.encrypted = 0 AND EXISTS (SELECT 1 FROM memory_embedding_security)
    BEGIN SELECT RAISE(ABORT, 'embedding cache requires encryption'); END;
  CREATE TRIGGER seal_embedding_update BEFORE UPDATE ON memory_embeddings
    WHEN NEW.encrypted = 0 AND EXISTS (SELECT 1 FROM memory_embedding_security)
    BEGIN SELECT RAISE(ABORT, 'embedding cache requires encryption'); END;
`;

export interface EmbeddingRow {
  key: string;
  model: string;
  dimensions: number;
  vector: Buffer;
  encrypted: number;
}

interface KeyState {
  key_check: Buffer;
  scrub_pending: number;
}

const format = 1;
const ivLength = 12;
const tagLength = 16;
const headerLength = 1 + ivLength + tagLength;
const check = Buffer.from("CortexDB embedding key check");
const checkContext = Buffer.from("CortexDB/embedding-key-check/v1");

function seal(data: Buffer, key: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(ivLength);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: tagLength });
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([Buffer.from([format]), iv, cipher.getAuthTag(), body]);
}

function unseal(data: Buffer, key: Buffer, aad: Buffer): Buffer {
  if (data.length < headerLength || data[0] !== format) {
    throw new Error("Invalid encrypted embedding format");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(1, 1 + ivLength), { authTagLength: tagLength });
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(1 + ivLength, headerLength));
  return Buffer.concat([decipher.update(data.subarray(headerLength)), decipher.final()]);
}

function rowContext(row: Pick<EmbeddingRow, "key" | "model" | "dimensions">): Buffer {
  return Buffer.from(JSON.stringify(["CortexDB/embedding/v1", row.key, row.model, row.dimensions]));
}

export function encryptEmbedding(row: Omit<EmbeddingRow, "encrypted">, key: Buffer): Buffer {
  return seal(row.vector, key, rowContext(row));
}

export function decryptEmbedding(row: EmbeddingRow, key: Buffer): Buffer {
  return unseal(row.vector, key, rowContext(row));
}

export function verifyEmbeddingKey(db: Database, key?: Buffer): KeyState | undefined {
  const state = db.prepare("SELECT key_check, scrub_pending FROM memory_embedding_security WHERE id = 1")
    .get() as KeyState | undefined;
  if (!state) return undefined;
  if (!key) throw new Error("This database has an encrypted embedding cache but no key was supplied");
  try {
    if (!unseal(state.key_check, key, checkContext).equals(check)) throw new Error("Invalid key check");
  } catch {
    throw new Error("The supplied key cannot authenticate the encrypted embedding cache");
  }
  return state;
}

export function recordEmbeddingKey(db: Database, key: Buffer, scrubPending: boolean): void {
  db.prepare(`
    INSERT INTO memory_embedding_security (id, key_check, scrub_pending) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET key_check = excluded.key_check, scrub_pending = excluded.scrub_pending
  `).run(seal(check, key, checkContext), Number(scrubPending));
}

/** Seal legacy cache rows before opening for use, then purge old database and WAL pages. */
export function prepareEmbeddingEncryption(db: Database, key: Buffer | undefined, writable: boolean): void {
  const state = verifyEmbeddingKey(db, key);
  if (!key || (state && !state.scrub_pending)) return;
  if (!writable) {
    if (state) throw new Error("Embedding encryption migration needs a writable open to finish");
    return;
  }

  if (!state) {
    db.pragma("secure_delete = ON");
    db.transaction(() => {
      if (verifyEmbeddingKey(db, key)) return;
      // Authenticate the legacy text key before binding the new cache to it.
      const node = db.prepare("SELECT content FROM memory_nodes WHERE content LIKE 'cdbe1:%' LIMIT 1")
        .pluck().get() as string | undefined;
      const history = db.prepare(`
        SELECT json_extract(before_json, '$.content') FROM commit_ops
        WHERE json_extract(before_json, '$.content') LIKE 'cdbe1:%' LIMIT 1
      `).pluck().get() as string | undefined;
      for (const value of [node, history]) {
        if (value) decryptText(value, key);
      }
      const head = db.prepare("SELECT * FROM memory_embeddings WHERE encrypted = 0 ORDER BY key LIMIT 128");
      const next = db.prepare("SELECT * FROM memory_embeddings WHERE key > ? AND encrypted = 0 ORDER BY key LIMIT 128");
      const update = db.prepare("UPDATE memory_embeddings SET vector = ?, encrypted = 1 WHERE key = ?");
      let batch = head.all() as EmbeddingRow[];
      while (batch.length) {
        for (const row of batch) update.run(encryptEmbedding(row, key), row.key);
        batch = next.all(batch[batch.length - 1].key) as EmbeddingRow[];
      }
      recordEmbeddingKey(db, key, true);
    }).immediate();
  }

  if (!verifyEmbeddingKey(db, key)?.scrub_pending) return;
  db.exec("VACUUM");
  const [status] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
  if (status.busy) throw new Error("Close other database connections and reopen to finish embedding encryption");
  db.transaction(() => {
    verifyEmbeddingKey(db, key);
    db.prepare("UPDATE memory_embedding_security SET scrub_pending = 0 WHERE id = 1").run();
  }).immediate();
}
