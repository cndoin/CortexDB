/**
 * Erasure as distinct from invalidation (module 18).
 *
 * THE DISTINCTION THIS MODULE EXISTS FOR.
 *
 * Invalidation says a fact stopped being true. The row stays, the audit stays, `asOf` can still return it,
 * and that is correct -- a memory system that forgets what it used to believe cannot explain a decision.
 *
 * Erasure says a PERSON asked us not to keep it. That must remove every copy, and the version machinery is
 * exactly what makes "every copy" hard. There are six places a fact's text can survive a naive delete:
 *
 *   1. `memory_nodes.content`          the row itself
 *   2. `memory_nodes` in a version chain   superseded predecessors hold the OLD text, which may be the
 *                                      sensitive part ("the old key was AKIA...")
 *   3. `memory_fts.content`            the full-text index, a second copy of the text
 *   4. `commit_ops.before_json`        the audit ledger stores the entire row before and after every write,
 *                                      so the text is there N times
 *   5. embedding cache                 keyed on content hash, so the vector is there and the key is a
 *                                      fingerprint of what was erased
 *   6. backups                          outside this database, and this function says so rather than
 *                                      pretending to have handled it
 *
 * DELETING ONLY THE NODE IS THE OBVIOUS IMPLEMENTATION AND IT IS WRONG IN A WAY THAT LOOKS FINE. The row
 * disappears from search, so the caller believes the erasure worked -- while the ledger still contains the
 * text in plain sight and a `db-backup` taken last week still contains everything.
 *
 * WHAT THIS MODULE WILL NOT DO. It will not claim to erase a backup: that is a retention-policy question
 * with a physical answer (delete the file), and reporting success we cannot verify is worse than reporting
 * the limitation. `backups` in the report is always a list of what the caller must handle.
 *
 * It also will not erase an id it cannot find AND report success silently. `not_found` is returned so a
 * caller can distinguish "already gone" from "I typed the wrong id".
 */

import { createHash } from "node:crypto";
import { embeddingKey } from "../engine/embedder.js";
import type { Database } from "better-sqlite3";
import { decryptText, isEncrypted } from "./encryption.js";
import { verifyEmbeddingKey } from "./embedding-encryption.js";
import { reconcileRedirectSource, redirectPredecessors } from "./redirect-coordinates.js";

/** Keep the request key reserved without retaining a verifier for erased text. */
export const ERASED_WRITE_FINGERPRINT = "privacy-erased";

export interface EraseTarget {
  id: string;
  /** Whether to also erase versions this fact superseded, which may hold older sensitive text. */
  include_chain?: boolean;
  /** Why the erasure was requested, recorded in a commit with the reason and NO content. */
  reason?: string;
}

export interface ErasureReport {
  requested: string[];
  erased: { id: string; versions_removed: number; ledger_entries_scrubbed: number }[];
  not_found: string[];
  /** Account for content fingerprints removed, including confirmed re-erasure of legacy tombstones. */
  receipt_fingerprints_scrubbed: number;
  /** Copies that remain outside this database, named so the caller can act. */
  outside_database: string[];
  /** A digest of what was erased, so a later audit can prove the erasure happened without keeping the text. */
  audit_digest: string;
  summary: string;
}

export function recordErasedIds(db: Database, ids: Iterable<string>): void {
  db.exec("CREATE TABLE IF NOT EXISTS memory_erased_ids (id TEXT PRIMARY KEY) WITHOUT ROWID");
  const mark = db.prepare("INSERT OR IGNORE INTO memory_erased_ids (id) VALUES (?)");
  const reserve = db.prepare("INSERT OR IGNORE INTO memory_ids (id) VALUES (?)");
  let added = 0;
  for (const id of ids) {
    added += mark.run(id).changes;
    reserve.run(id);
  }
  if (added && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sync_revision' AND type = 'table'").get()) {
    db.exec("UPDATE sync_revision SET revision = revision + 1 WHERE slot = 1");
  }
}

export function readErasedIds(db: Database): Set<string> {
  const ids = new Set<string>();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_erased_ids' AND type = 'table'").get()) {
    const rows = db.prepare("SELECT id FROM memory_erased_ids").pluck().all() as string[];
    for (const id of rows) ids.add(id);
  }
  // Erasures from older databases have a scrubbed ledger but lack explicit markers.
  const legacy = db.prepare(`
    SELECT DISTINCT target_id FROM commit_ops
     WHERE target_kind = 'node'
       AND (before_json = '{"erased":true}' OR after_json = '{"erased":true}')
       AND NOT EXISTS (SELECT 1 FROM memory_nodes WHERE id = commit_ops.target_id)
  `).pluck().all() as string[];
  for (const id of legacy) ids.add(id);
  return ids;
}

/**
 * Erase facts and every copy of their text from this database.
 *
 * Runs in a single transaction. A partial erase is the worst outcome: it looks complete from the search
 * index while some copies survive, so there is no signal that anything went wrong.
 */
export function eraseFacts(
  db: Database,
  targets: EraseTarget[],
  options: { now: number; models?: string[]; encryptionKey?: Buffer } = { now: Date.now() },
): ErasureReport {
  const nowIso = new Date(options.now).toISOString();
  const requested = targets.map((target) => target.id);
  const erased: ErasureReport["erased"] = [];
  const notFound: string[] = [];
  const digestParts: string[] = [];
  let receiptFingerprintsScrubbed = 0;
  db.pragma("secure_delete = ON");

  const nodeSelect = db.prepare("SELECT id, content, valid_from, recorded_at FROM memory_nodes WHERE id = ?");
  const chainSelect = db.prepare(`
    SELECT to_id FROM memory_edges WHERE from_id = ? AND kind = 'REPLACED_BY'
    UNION
    SELECT from_id FROM memory_edges WHERE to_id = ? AND kind = 'REPLACED_BY'
  `);
  const deleteNode = db.prepare("DELETE FROM memory_nodes WHERE id = ?");
  const hasFts = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_fts' AND type = 'table'").get();
  const deleteFts = hasFts ? db.prepare("DELETE FROM memory_fts WHERE id = ?") : undefined;
  // The ledger is scrubbed rather than deleted: the FACT that a write happened is auditable history, the
  // CONTENT of that write is what the user asked us to remove. Replacing the payload with a tombstone keeps
  // the commit chain intact -- rollback still knows a row changed -- while removing the text.
  const scrubOps = db.prepare(`
    UPDATE commit_ops
       SET before_json = CASE WHEN before_json IS NULL THEN NULL ELSE '{"erased":true}' END,
           after_json  = CASE WHEN after_json  IS NULL THEN NULL ELSE '{"erased":true}' END
     WHERE target_kind = 'node' AND target_id = ?
  `);
  // Request IDs remain reserved forever. The original deterministic digest
  // of their input would otherwise allow guessing erased low-entropy text.
  // The first operation identifies the request's own node, not a predecessor
  // merely mentioned by the write. Only canonical erased images qualify.
  const scrubReceipts = db.prepare(`
    UPDATE memory_write_requests SET fingerprint = ?
    WHERE fingerprint <> ? AND commit_id IN (
      SELECT commit_id FROM commit_ops
      WHERE seq = 0 AND target_kind = 'node' AND target_id = ?
        AND after_json = '{"erased":true}'
    )`
  );
  const scrubRequestFingerprints = (id: string) => {
    receiptFingerprintsScrubbed += scrubReceipts.run(ERASED_WRITE_FINGERPRINT, ERASED_WRITE_FINGERPRINT, id).changes;
  };
  const readOps = db.prepare(
    "SELECT before_json, after_json FROM commit_ops WHERE target_kind = 'node' AND target_id = ?",
  );
  // Edges reference nodes with ON DELETE CASCADE, but the redirect index has its own table that does not.
  const deleteRedirects = db.prepare("DELETE FROM memory_redirects WHERE from_id = ? OR to_id = ?");
  const deleteEmbedding = db.prepare("DELETE FROM memory_embeddings WHERE key = ?");
  const run = db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_embedding_security'").get()) {
      verifyEmbeddingKey(db, options.encryptionKey);
    }
    const clearCandidate = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='candidate_review' AND type='table'").get()
      ? db.prepare("UPDATE candidate_review SET node_id = NULL, payload = NULL, fingerprint = NULL WHERE node_id = ?") : undefined;
    const studioCleanup=["studio_line_info","studio_entry","studio_sources"].filter(name=>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'").get(name)
    ).map(name=>db.prepare("DELETE FROM "+name+" WHERE node=?"));
    const models = db.prepare("SELECT DISTINCT model, dimensions FROM memory_embeddings").all() as
      { model: string; dimensions: number }[];
    for (const target of targets) {
      const row = nodeSelect.get(target.id) as
        | { id: string; content: string; valid_from: string; recorded_at: string }
        | undefined;

      if (!row) {
        // Explicitly re-erasing a previously erased ID upgrades its legacy
        // receipt fingerprints; ordinary reads never rewrite existing files.
        scrubRequestFingerprints(target.id);
        notFound.push(target.id);
        continue;
      }

      // The chain, when asked for. A predecessor can hold text that is MORE sensitive than the current
      // version ("the key was AKIA...", later corrected to "the key was rotated"), so erasing only the
      // named id would leave the interesting part behind.
      const ids = new Set<string>([target.id]);
      if (target.include_chain) {
        // Iteration includes newly discovered IDs, with the set bounding traversal even across cycles.
        for (const id of ids) {
          const links = chainSelect.pluck().all(id, id) as string[];
          for (const other of links) ids.add(other);
        }
      }

      let versionsRemoved = 0;
      let ledgerEntries = 0;
      recordErasedIds(db, ids);

      for (const id of ids) {
        const before = nodeSelect.get(id) as { content: string } | undefined;
        if (!before) continue;

        // The digest commits to WHAT was erased without retaining it: a SHA-256 of the id and its recorded
        // time. Including the content would defeat the purpose; excluding the id would make the record
        // useless for proving that a specific request was honoured.
        digestParts.push(`${id}:${nowIso}`);

        const predecessors = redirectPredecessors(db,id);
        deleteFts?.run(id);
        deleteRedirects.run(id, id);
        const operations = readOps.all(id) as { before_json: string | null; after_json: string | null }[];
        if (models.length) {
          const contents = new Set([before.content]);
          for (const operation of operations) {
            for (const image of [operation.before_json, operation.after_json]) {
              const content = image ? JSON.parse(image)?.content : undefined;
              if (typeof content === "string") contents.add(content);
            }
          }
          for (const stored of contents) {
            if (isEncrypted(stored) && !options.encryptionKey) throw new Error("A key is required to erase encrypted embeddings");
            const content = options.encryptionKey ? decryptText(stored, options.encryptionKey) : stored;
            for (const { model, dimensions } of models) {
              deleteEmbedding.run(embeddingKey(`${model}:${dimensions}`, content));
              deleteEmbedding.run(embeddingKey(model, content));
            }
          }
        }
        ledgerEntries += operations.length;
        scrubOps.run(id);
        scrubRequestFingerprints(id);
        clearCandidate?.run(id);
        for(const remove of studioCleanup)remove.run(id);
        deleteNode.run(id);
        // Erasing the newest successor may leave a historical branch in the
        // graph. Restore the matching derived redirect inside the same erase.
        for (const predecessor of predecessors) reconcileRedirectSource(db,predecessor);
        versionsRemoved++;
      }

      erased.push({
        id: target.id,
        versions_removed: versionsRemoved,
        ledger_entries_scrubbed: ledgerEntries,
      });
    }
  });

  run.immediate();

  const outside: string[] = [];
  outside.push(
    "database backups: an existing backup file still contains the erased rows. Erasure covers this database only -- " +
      "retention policy has to age out or delete affected backups",
  );

  const totalVersions = erased.reduce((sum, entry) => sum + entry.versions_removed, 0);
  const totalLedger = erased.reduce((sum, entry) => sum + entry.ledger_entries_scrubbed, 0);

  const summary = erased.length === 0
    ? notFound.length === 0 ? "nothing was requested" : `nothing was erased: ${notFound.length} id(s) were not found`
    : `erased ${erased.length} fact(s) and ${totalVersions - erased.length} chained version(s), scrubbed ` +
      `${totalLedger} ledger entries. ${outside.length} location(s) remain outside this database.`;
  return {
    requested,
    erased,
    not_found: notFound,
    receipt_fingerprints_scrubbed: receiptFingerprintsScrubbed,
    outside_database: outside,
    audit_digest: `sha256:${createDigest(digestParts)}`,
    summary: receiptFingerprintsScrubbed > 0
      ? `${summary} Scrubbed ${receiptFingerprintsScrubbed} request fingerprint(s).`
      : summary,
  };
}

/**
 * A stable digest of the erased set.
 *
 * Deliberately not a cryptographic commitment to the content: a hash of the content would be a hash of the
 * very thing the user asked us to forget, and short strings are brute-forceable. What is recorded is which
 * ids were erased and when.
 */
function createDigest(parts: string[]): string {
  return createHash("sha256").update([...parts].sort().join("\n")).digest("hex");
}
