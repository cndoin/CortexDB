import type { Database } from "better-sqlite3";
import { decryptText, encryptText, isEncrypted, keyFingerprint, sameKey } from "./encryption.js";
import { decryptEmbedding, encryptEmbedding, recordEmbeddingKey, verifyEmbeddingKey, type EmbeddingRow } from "./embedding-encryption.js";

export interface RotationReport {
  reencrypted: number;
  sealed: number;
  embeddings: number;
  history: number;
  studioTitles?: number;
  candidates?: number;
  entityDirectory?: boolean;
  from: string;
  to: string;
}

export class RotationFailure extends Error {
  constructor(readonly kind: "wrong-old-key" | "mixed-keys" | "no-rows", message: string) {
    super(message);
    this.name = "RotationFailure";
  }
}

/** Validate and rewrite live text, titles, historical images and embeddings under one database lock. */
export function rotateKey(db: Database, oldKey: Buffer, newKey: Buffer, { dryRun = false } = {}): RotationReport {
  if (sameKey(oldKey, newKey)) throw new RotationFailure("no-rows", "the old and new keys are the same; nothing to rotate");
  const transaction = db.transaction((): RotationReport => {
    const report: RotationReport = {
      reencrypted: 0, sealed: 0, embeddings: 0, history: 0,
      from: keyFingerprint(oldKey).slice(0, 12), to: keyFingerprint(newKey).slice(0, 12),
    };
    const unreadable: string[] = [];
    let checked = 0;
    let failed = 0;
    const validate = (name: string, read: () => unknown) => {
      checked++;
      try {
        read();
      } catch {
        failed++;
        if (unreadable.length < 5) unreadable.push(name);
      }
    };

    const nodes = db.prepare("SELECT id, content FROM memory_nodes ORDER BY id").all() as { id: string; content: string }[];
    for (const row of nodes) {
      if (isEncrypted(row.content)) {
        validate(row.id, () => decryptText(row.content, oldKey));
        report.reencrypted++;
      } else report.sealed++;
    }

    const history = db.prepare(`
      SELECT id, before_json, after_json FROM commit_ops
      WHERE before_json LIKE '%"content":"cdbe1:%' OR after_json LIKE '%"content":"cdbe1:%'
    `).all() as { id: number; before_json: string | null; after_json: string | null }[];
    const updates: { id: number; before: string | null; after: string | null }[] = [];
    for (const row of history) {
      const rotateImage = (json: string | null): string | null => {
        if (!json) return null;
        const image = JSON.parse(json);
        const content = image?.content;
        if (typeof content !== "string" || !isEncrypted(content)) return json;
        report.history++;
        let plaintext: string | undefined;
        validate(`commit operation ${row.id}`, () => { plaintext = decryptText(content, oldKey); });
        return !dryRun && plaintext !== undefined ? JSON.stringify({ ...image, content: encryptText(plaintext, newKey) }) : json;
      };
      updates.push({ id: row.id, before: rotateImage(row.before_json), after: rotateImage(row.after_json) });
    }

    const hasSecurity = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_embedding_security'",
    ).get();
    let hasKeyCheck = false;
    if (hasSecurity && db.prepare("SELECT 1 FROM memory_embedding_security WHERE id = 1").get()) {
      hasKeyCheck = true;
      let pending = false;
      validate("embedding key check", () => { pending = Boolean(verifyEmbeddingKey(db, oldKey)?.scrub_pending); });
      if (pending) throw new Error("Reopen the database with its current key to finish embedding encryption before rotating");
    }
    if (hasSecurity) {
      for (const row of db.prepare("SELECT * FROM memory_embeddings WHERE encrypted = 1").iterate() as Iterable<EmbeddingRow>) {
        validate(`embedding ${row.key}`, () => decryptEmbedding(row, oldKey));
        report.embeddings++;
      }
    }
    const candidates = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='candidate_review' AND type='table'").get()
      ? db.prepare("SELECT id, payload, fingerprint FROM candidate_review WHERE payload IS NOT NULL").all() as { id: string; payload: string; fingerprint: string }[]
      : [];
    for (const row of candidates) {
      if (isEncrypted(row.payload)) validate(`candidate ${row.id}`, () => decryptText(row.payload, oldKey));
      if (isEncrypted(row.fingerprint)) validate(`candidate receipt ${row.id}`, () => decryptText(row.fingerprint, oldKey));
    }
    if (candidates.length) report.candidates = candidates.length;
    const titles = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='studio_threads' AND type='table'").get()
      ? db.prepare("SELECT id, title FROM studio_threads WHERE title <> ''").all() as { id: string; title: string }[]
      : [];
    for (const row of titles) {
      if (isEncrypted(row.title)) validate("Studio title", () => decryptText(row.title, oldKey));
    }
    if (titles.length) report.studioTitles = titles.length;
    const directory = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='entity_directory' AND type='table'").get()
      ? db.prepare("SELECT payload FROM entity_directory WHERE id=1").pluck().get() as string : undefined;
    if (directory) {
      report.entityDirectory = true;
      if (isEncrypted(directory)) validate("entity directory", () => decryptText(directory, oldKey));
    }
    if (failed) {
      throw new RotationFailure(failed === checked ? "wrong-old-key" : "mixed-keys",
        `${failed} value(s) cannot be decrypted with the supplied old key: ${unreadable.join(", ")}. Nothing was written.`);
    }
    if (dryRun) return report;

    if (directory) db.prepare("UPDATE entity_directory SET payload=? WHERE id=1").run(encryptText(decryptText(directory, oldKey), newKey));
    if (titles.length) {
      const update = db.prepare("UPDATE studio_threads SET title = ? WHERE id = ?");
      for (const row of titles) update.run(encryptText(decryptText(row.title, oldKey), newKey), row.id);
    }
    const updateNode = db.prepare("UPDATE memory_nodes SET content = ? WHERE id = ?");
    for (const row of nodes) updateNode.run(encryptText(decryptText(row.content, oldKey), newKey), row.id);
    const updateImage = db.prepare("UPDATE commit_ops SET before_json = ?, after_json = ? WHERE id = ?");
    for (const row of updates) updateImage.run(row.before, row.after, row.id);

    if (report.embeddings) {
      const keys = db.prepare("SELECT key FROM memory_embeddings WHERE encrypted = 1").pluck().all() as string[];
      const read = db.prepare("SELECT * FROM memory_embeddings WHERE key = ?");
      const update = db.prepare("UPDATE memory_embeddings SET vector = ? WHERE key = ?");
      for (const key of keys) {
        const row = read.get(key) as EmbeddingRow;
        update.run(encryptEmbedding({ ...row, vector: decryptEmbedding(row, oldKey) }, newKey), key);
      }
    }
    if (candidates.length) {
      const update = db.prepare("UPDATE candidate_review SET payload = ?, fingerprint = ? WHERE id = ?");
      for (const row of candidates) update.run(
        encryptText(decryptText(row.payload, oldKey), newKey),
        encryptText(decryptText(row.fingerprint, oldKey), newKey), row.id,
      );
    }
    if (hasKeyCheck) recordEmbeddingKey(db, newKey, false);
    return report;
  });
  return dryRun ? transaction() : transaction.immediate();
}
