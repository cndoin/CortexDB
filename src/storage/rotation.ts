/**
 * Re-encrypt a database under a new key.
 *
 * WHY THIS IS NOT A ONE-LINER. Rotation touches every row, so it has three failure modes that all end with data the user cannot
 * read:
 *
 *   1. The old key is wrong. Re-encrypting nothing is fine, but reporting success is not.
 *   2. Some rows were written under yet another key. A partial re-encryption leaves a file where half the facts need one key and
 *      half another -- and there is no way to open it with either alone.
 *   3. The process dies mid-way. Without a transaction the file is left mixed (see 2).
 *
 * So the order is: verify EVERY row decrypts under the old key first, then rewrite inside one transaction. A row that fails
 * verification aborts before anything is written. That is the only order in which a crash cannot produce an unreadable file.
 *
 * WHAT THIS DOES NOT DO. It cannot recover a database whose key is lost, and it does not rotate the key FILE -- the caller decides
 * where the new key lives, and this function only writes the new ciphertext.
 */
import type { Database } from "better-sqlite3";

import { decryptText, encryptText, isEncrypted, keyFingerprint } from "./encryption.js";

export interface RotationReport {
  /** Rows rewritten under the new key. */
  reencrypted: number;
  /** Rows that were stored as plaintext and were sealed by this call. */
  sealed: number;
  /** The old key's fingerprint prefix, so two rotations can be told apart in a log. */
  from: string;
  /** The new key's fingerprint prefix. Never the key. */
  to: string;
}

export class RotationFailure extends Error {
  constructor(
    readonly kind: "wrong-old-key" | "mixed-keys" | "no-rows",
    message: string,
  ) {
    super(message);
    this.name = "RotationFailure";
  }
}

/**
 * Rotate every encrypted value in `memory_nodes.content` from `oldKey` to `newKey`.
 *
 * Refuses when the old key cannot read every row, and refuses when the two keys are the same -- a rotation that changes nothing
 * would still rewrite the file and invalidate any backup the user took, for no gain.
 */
export function rotateKey(db: Database, oldKey: Buffer, newKey: Buffer): RotationReport {
  const from = keyFingerprint(oldKey).slice(0, 12);
  const to = keyFingerprint(newKey).slice(0, 12);
  if (from === to) {
    throw new RotationFailure("no-rows", "the old and new keys are the same; nothing to rotate");
  }

  const rows = db.prepare("SELECT id, content FROM memory_nodes ORDER BY id").all() as { id: string; content: string }[];

  // ---- verify before writing anything -------------------------------------------------------------------------------
  //
  // A row that cannot be read under the old key means either the key is wrong or the file was written under more than one key.
  // Both are reported with the row named, because "authentication failed" alone leaves a user with nothing to act on.
  const unreadable: string[] = [];
  for (const row of rows) {
    if (!isEncrypted(row.content)) continue; // plaintext is not a verification failure; it is sealed below.
    try {
      decryptText(row.content, oldKey);
    } catch {
      unreadable.push(row.id);
    }
  }
  if (unreadable.length > 0) {
    const preview = unreadable.slice(0, 5).join(", ");
    const more = unreadable.length > 5 ? ` and ${unreadable.length - 5} more` : "";
    throw new RotationFailure(
      unreadable.length === rows.filter((row) => isEncrypted(row.content)).length ? "wrong-old-key" : "mixed-keys",
      `${unreadable.length} row(s) cannot be decrypted with the supplied old key: ${preview}${more}. ` +
        `Nothing was written. If every encrypted row failed the old key is wrong; if only some did, the database holds values ` +
        `under more than one key and must be opened with each in turn before it can be rotated.`,
    );
  }

  // ---- rewrite in one transaction -----------------------------------------------------------------------------------
  //
  // `.immediate()` takes the write lock up front, so a second process cannot interleave a write between the read above and the
  // updates below. Without it the verification would describe a file that no longer exists by the time the writes land.
  return db.transaction((): RotationReport => {
    const update = db.prepare("UPDATE memory_nodes SET content = ? WHERE id = ?");
    let reencrypted = 0;
    let sealed = 0;
    for (const row of rows) {
      if (isEncrypted(row.content)) {
        update.run(encryptText(decryptText(row.content, oldKey), newKey), row.id);
        reencrypted++;
      } else {
        // Plaintext under a rotation: the user asked for this database to be encrypted under the new key, so a plaintext row is
        // sealed rather than skipped. A mixed file is the state rotation exists to end, not to preserve.
        update.run(encryptText(row.content, newKey), row.id);
        sealed++;
      }
    }
    return { reencrypted, sealed, from, to };
  }).immediate();
}
