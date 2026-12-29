import { entityDirectory } from "../engine/conflict.js";
import { decryptText, encryptText, isEncrypted } from "./encryption.js";
import type { MemoryService } from "./service.js";

export type EntityRecord = { id: string; aliases: string[] };

function validated(input: unknown): EntityRecord[] {
  if (Array.isArray(input) && input.length === 0) return [];
  if (input === undefined) throw new Error("entities is required");
  entityDirectory(input);
  const records = (input as EntityRecord[]).map(({ id, aliases }) => ({ id, aliases }));
  if (records.some(record => record.aliases.some(name => /[,，\r\n]/.test(name)))) throw new Error("Invalid entity alias separator");
  if (JSON.stringify(records).length > 32768) throw new Error("Entity directory exceeds 32768 characters");
  return records;
}

export function readEntities(service: MemoryService): { revision: number; entities: EntityRecord[] } {
  const db = service.store.db;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entity_directory'").get()) {
    return { revision: 0, entities: [] };
  }
  const row = db.prepare("SELECT revision, payload FROM entity_directory WHERE id=1").get() as { revision: number; payload: string } | undefined;
  if (!row) return { revision: 0, entities: [] };
  const key = service.store.encryptionKeyForLedger;
  if (isEncrypted(row.payload) && !key) throw new Error("Encrypted entity directory requires a key");
  return { revision: row.revision, entities: validated(JSON.parse(key ? decryptText(row.payload, key) : row.payload)) };
}

export function saveEntities(service: MemoryService, input: Record<string, unknown>) {
  const entities = validated(input.entities);
  const db = service.store.db;
  return db.transaction(() => {
    const current = readEntities(service);
    if (input.revision !== current.revision) throw new Error("Entity directory changed. Reload the latest revision.");
    const payload = JSON.stringify(entities);
    if (JSON.stringify(current.entities) === payload) return current;
    const revision = current.revision + 1;
    const key = service.store.encryptionKeyForLedger;
    db.exec("CREATE TABLE IF NOT EXISTS entity_directory (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL)");
    db.prepare("INSERT OR REPLACE INTO entity_directory VALUES (1, ?, ?)").run(revision, key ? encryptText(payload, key) : payload);
    return { revision, entities };
  }).immediate();
}
