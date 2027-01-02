/**
 * Bi-temporal SQLite storage with immutable commits.
 *
 * The schema choice is the point of the whole project, so it is worth stating:
 *
 *   A CORRECTION NEVER OVERWRITES A ROW. When a fact is superseded, a new node is written
 *   and the old one gets `invalidated_at`. That is why "stale-fact leakage" is even
 *   measurable -- a system that overwrites in place destroys the evidence that it ever
 *   knew something else, so you cannot count what leaked, only that the current text looks
 *   right.
 *
 *   Every service mutation records an ordered list of operations. Rollback replays these in
 *   reverse and marks reverted commits so they cannot be applied twice.
 *
 *   FTS5 IS AN INDEX, NOT A SOURCE OF TRUTH. The FTS table is rebuilt from `memory_nodes`
 *   when it drifts, and storage writes keep it in step. A corrupt index is recoverable; a corrupt
 *   source of truth is not.
 */

import { reconcileRedirectSource, redirectPredecessors } from "./redirect-coordinates.js";
import type Database from "better-sqlite3";
import { SchemaLockBusy } from "./operation-errors.js";
import { databaseFileKey, openDatabase } from "./database-connection.js";
import { encryptText, decryptText, isEncrypted } from "./encryption.js";
import { decodeEmbedding, quantizeEmbedding } from "./embedding-codec.js";
import {
  decryptEmbedding, encryptEmbedding, EMBEDDING_SECURITY_SCHEMA, prepareEmbeddingEncryption,
  verifyEmbeddingKey, type EmbeddingRow,
} from "./embedding-encryption.js";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { lexicalTokens } from "../engine/text.js";
import { ERASED_WRITE_FINGERPRINT } from "./erase.js";

export function ftsContent(content: string): string {
  // Preserve English FTS length and stemming. Separate Han characters before unicode61
  // sees them, so it can match the same units used by lexicalTokens.
  return content.normalize("NFKC").replace(/\p{Script=Han}/gu, (char) => ` ${char} `);
}

/** The durable idempotency receipt has this shape since its first schema. */
export function validWriteReceipt(value: string): boolean {
  try {
    const receipt = JSON.parse(value) as { superseded?: unknown; edges?: unknown; replacement_outcomes?: unknown } | null;
    if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)
        || !Array.isArray(receipt.superseded) || !receipt.superseded.every(id => typeof id === "string")
        || typeof receipt.edges !== "number" || !Number.isSafeInteger(receipt.edges) || receipt.edges < 0) return false;
    // Older receipts intentionally omit this optional field. For new receipts,
    // the superseded projection must match exactly, in order and multiplicity.
    // Lenient replacement lists may contain repeated or unknown targets.
    const outcomes = receipt.replacement_outcomes;
    if (outcomes === undefined) return true;
    if (!Array.isArray(outcomes) || !outcomes.every(item => item !== null && typeof item === "object"
        && !Array.isArray(item) && typeof item.id === "string"
        && ["superseded", "historical_link", "not_found"].includes(item.status))) return false;
    const projection = outcomes.filter(item => item.status === "superseded").map(item => item.id);
    const superseded = receipt.superseded;
    return projection.length === superseded.length && projection.every((id, i) => id === superseded[i]);
  } catch {
    return false;
  }
}

/** Existing versions used lowercase SHA-256 digests. Privacy-erased writes
 * may instead have the fixed marker, but only alongside the corresponding
 * canonical erased first operation. Treat arbitrary fingerprint shapes as
 * damaged receipts rather than as a legitimate input conflict. */
export function validStoredWriteFingerprint(value: unknown, after: string | null): boolean {
  if (typeof value !== "string") return false;
  if (value.length === 64 && /^[0-9a-f]{64}$/.test(value)) return true;
  return value === ERASED_WRITE_FINGERPRINT && after === '{"erased":true}';
}

/** Format-2 ledger invariants understood by the exact rollback implementation.
 * Erasure tombstones intentionally retain no row identity/content. They are
 * structurally healthy history but are irreversible, not valid undo images.
 */
export function validRollbackOperation(
  op: string, kind: string, target: string, before: string | null, after: string | null,
): boolean {
  if (kind !== "node" && kind !== "edge") return false;
  if (typeof target !== "string" || !target ||
      (kind === "edge" && (!/^\d+$/.test(target) || !Number.isSafeInteger(Number(target)) || Number(target) <= 0))) return false;
  if (op !== "insert" && op !== "update" && !(op === "invalidate" && kind === "node")) return false;
  function image(value: string | null, isBefore: boolean): boolean {
    if (typeof value !== "string") return false;
    if (kind === "node" && value === '{"erased":true}') return true;
    try {
      const row = JSON.parse(value);
      if (row === null || typeof row !== "object" || Array.isArray(row)) return false;
      if (kind === "edge") {
        return typeof row.id === "number" && String(row.id) === target
          && typeof row.from_id === "string" && typeof row.to_id === "string" && typeof row.kind === "string"
          && Number.isFinite(row.weight) && Number.isSafeInteger(row.coactivation_count);
      }
      return row.id === target
        // After-images may intentionally omit text. A before-image must
        // preserve the previous content (plain or sealed), not silently take
        // the possibly different current row's text during exact rollback.
        && (typeof row.content === "string" || (!isBefore && row.content === undefined))
        && ["valid_from", "recorded_at", "source_authority", "last_activated_at", "session_id", "topic"]
          .every((key) => typeof row[key] === "string")
        && ["valid_to", "invalidated_at"].every((key) => row[key] === null || typeof row[key] === "string")
        && Number.isFinite(row.alpha) && Number.isSafeInteger(row.validation_count)
        && Number.isSafeInteger(row.created_commit)
        && (typeof row.is_guardrail === "boolean" || row.is_guardrail === 0 || row.is_guardrail === 1)
        && (row.memory_type === undefined || typeof row.memory_type === "string")
        && (row.archived_at === undefined || row.archived_at === null || typeof row.archived_at === "string");
    } catch { return false; }
  }
  return (op === "insert" ? before === null : image(before, true)) && image(after, false);
}

/** Historical format-1 ledgers may be incomplete but remain readable. Refuse
 * exact undo when a prior node's text cannot be proven, rather than guessing. */
function hasPriorNodeContent(value: string | null): boolean {
  if (typeof value !== "string") return false;
  if (value === '{"erased":true}') return true; // handled by the erasure guard
  try {
    const image = JSON.parse(value);
    return image !== null && typeof image === "object" && !Array.isArray(image) && typeof image.content === "string";
  } catch { return false; }
}

/** A durable write receipt must refer to the original upsert operation,
 * never an arbitrary commit's node/edge or an incomplete operation chain.
 * Privacy-erased receipts keep a tombstone instead of the original text.
 */
export function validReceiptOperation(
  commitId: number, kind: string, op: string, target: string, after: string | null,
): boolean {
  if (kind !== "node" || (op !== "insert" && op !== "update") || typeof after !== "string") return false;
  if (after === '{"erased":true}') return true;
  try {
    const row = JSON.parse(after);
    return row !== null && typeof row === "object" && !Array.isArray(row) && row.created_commit === commitId && row.id === target
      && (row.content === undefined || typeof row.content === "string");
  } catch { return false; }
}

export interface StorageOptions {
  /** Path to the SQLite file, or ":memory:" for tests and benchmarks. */
  path: string;
  /** Create the schema if missing. Off only for schema-migration tooling. */
  migrate?: boolean;
  /** Lazy HTTP projects must not park the event loop on an initial schema lock. */
  nonBlockingOpen?: boolean;
  /** Inspect an existing database without migrating it. */
  readonly?: boolean;
  embeddingStorage?: "float32" | "int8";
  fileKey?: Buffer | null;
  /**
   * Maintain the FTS5 full-text table. Default `true`.
   *
   * WHY THIS IS OPTIONAL AT ALL, and it is not for speed.
   *
   * `memory_fts` is a SECOND copy of every fact's text, and FTS5 keeps a third in its shadow table
   * (`memory_fts_content`). Measured: the FTS table is 33.4% of the database file. It is also NOT on the
   * production read path -- `MemoryService.query()` serves ranking from `indexed`, which is built from
   * `allNodes()`, and deleting every FTS row was measured to leave the ranking identical (see
   * scripts/fts-cost.ts). Its only consumer in this tree is `BM25Retriever` in
   * `src/benchmark/retrievers.ts`, i.e. the benchmark baseline that exists to be beaten.
   *
   * So a FILE can now be created without three copies of the user's text in it. That is the point: the
   * encryption story cannot be told while two of three copies exist solely to serve a baseline, and
   * docs/decisions/encryption-not-wired.md is blocked on exactly this.
   *
   * The benchmark needs it, so the default stays `true` and nothing that measures the baseline changes.
   */
  fullTextIndex?: boolean;
  /**
   * Encrypt `memory_nodes.content` at rest. Default `false`.
   *
   * MEASURED BEFORE THIS WAS OFFERED, not after: with `fullTextIndex:false` and `redactLedgerContent:true` an exhaustive scan
   * of every table and column finds the text in exactly one place, `memory_nodes.content`. So one encryption point covers the
   * whole database. With either of those options left at its default there is a second or third copy that this does NOT
   * cover, and `inspect` reports which -- claiming otherwise would be the false assurance that
   * docs/decisions/encryption-not-wired.md exists to prevent.
   *
   * The key is 32 bytes, supplied by the caller or loaded from `CORTEXDB_KEY_FILE` / `CORTEXDB_ENCRYPTION_KEY`.
   */
  encryptionKey?: Buffer;
}

export interface CommitRow {
  id: number;
  hash: string;
  message: string;
  created_at: string;
  parent_id: number | null;
  op_count: number;
  reverted: number;
}

export interface CommitOp {
  id: number;
  commit_id: number;
  seq: number;
  op: string;
  target_kind: "node" | "edge";
  target_id: string;
  before_json: string | null;
  after_json: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_nodes (
  id                TEXT PRIMARY KEY,
  content           TEXT NOT NULL,
  valid_from        TEXT NOT NULL,
  valid_to          TEXT,
  recorded_at       TEXT NOT NULL DEFAULT '',
  invalidated_at    TEXT,
  source_authority  TEXT NOT NULL DEFAULT 'AI_INFERRED',
  alpha             REAL NOT NULL DEFAULT 0.6,
  validation_count  INTEGER NOT NULL DEFAULT 0,
  last_activated_at TEXT NOT NULL,
  is_guardrail      INTEGER NOT NULL DEFAULT 0,
  session_id        TEXT NOT NULL DEFAULT '',
  topic             TEXT NOT NULL DEFAULT '',
  -- Module 09: the lifecycle profile. Empty means the row predates typing and reads as SEMANTIC.
  memory_type       TEXT NOT NULL DEFAULT '',
  -- Module 18: archived facts stay true and stay readable, but stop being candidates for retrieval. Deliberately
  -- NOT invalidated_at: invalidation says the fact stopped being true, archiving says it is still true and we simply
  -- no longer want it in every search. Collapsing the two would make history unable to explain which happened.
  archived_at       TEXT,
  created_commit    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_nodes_live
  ON memory_nodes(invalidated_at) WHERE invalidated_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_nodes_session ON memory_nodes(session_id);
CREATE INDEX IF NOT EXISTS idx_nodes_topic ON memory_nodes(topic);

CREATE TABLE IF NOT EXISTS memory_edges (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id            TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  to_id              TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL,
  weight             REAL NOT NULL DEFAULT 1.0,
  coactivation_count INTEGER NOT NULL DEFAULT 0
);

-- A pair may carry at most one edge of each kind.
CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_unique
  ON memory_edges(from_id, to_id, kind);
CREATE INDEX IF NOT EXISTS idx_edges_from ON memory_edges(from_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON memory_edges(to_id);

CREATE TABLE IF NOT EXISTS memory_commits (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  hash       TEXT NOT NULL UNIQUE,
  message    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  parent_id  INTEGER REFERENCES memory_commits(id)
);

CREATE TABLE IF NOT EXISTS commit_ops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  commit_id   INTEGER NOT NULL REFERENCES memory_commits(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  op          TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT
);

CREATE INDEX IF NOT EXISTS idx_ops_commit ON commit_ops(commit_id, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  id UNINDEXED,
  content,
  tokenize = 'porter unicode61'
);

/**
 * Neural embedding cache.
 *
 * Keyed on a hash of (model id, content) rather than on the node id, so:
 *   - two facts with identical text share one embedding;
 *   - editing a fact's content produces a new key and re-embeds, instead of silently
 *     serving a vector for text that no longer exists;
 *   - switching models invalidates everything without a migration.
 *
 * Stored as a Float32 BLOB (1.5KB per vector at 384 dimensions) because a JSON array of
 * floats is roughly 6x larger and parses far slower than a memcpy.
 */
CREATE TABLE IF NOT EXISTS memory_embeddings (
  key        TEXT PRIMARY KEY,
  model      TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector     BLOB NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const STORAGE_SCHEMA_VERSION = 4;

const MIGRATE_V1 = `
  CREATE TABLE memory_ids (id TEXT PRIMARY KEY);
  INSERT INTO memory_ids SELECT id FROM memory_nodes;
  INSERT OR IGNORE INTO memory_ids
    SELECT target_id FROM commit_ops
    WHERE target_kind = 'node'
      AND NOT (target_id LIKE 'bulk:%' AND before_json IS NULL AND after_json IS NULL);
  CREATE TRIGGER reserve_memory_id AFTER INSERT ON memory_nodes
    BEGIN INSERT OR IGNORE INTO memory_ids(id) VALUES (NEW.id); END;

  CREATE TABLE memory_write_requests (
    request_id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL,
    commit_id INTEGER NOT NULL REFERENCES memory_commits(id),
    result_json TEXT NOT NULL
  );
`;

/**
 * v1 -> v2: split one clock into two.
 *
 * WHAT V1 ACTUALLY STORED. `invalidated_at` carried both meanings at once: "the fact stopped
 * being true" and "our record of it was superseded". That is exactly the conflation the
 * bi-temporal split removes, and a migration cannot recover a distinction the old schema never
 * wrote down -- so this one does not pretend to. It maps each old column to the role it
 * actually played, then says so:
 *
 *   valid_to    = invalidated_at   (when the fact stopped being true -- what the old
 *                                   retrieval filter consulted, so behaviour is unchanged)
 *   recorded_at = the creating commit's created_at, or valid_from when that commit is gone
 *
 * The distinction that v1 COULD represent is preserved exactly: rows stay live/dead as they
 * were. The distinction it could not represent -- a correction recorded later than the valid
 * time it describes -- begins to exist with this migration, and old rows cannot be retrofitted
 * with a transaction time they never had. They get the commit time, which is the closest
 * honest answer available.
 *
 * Each statement is conditional on the column actually being absent, so this runs safely both
 * on a v1 database (where the columns do not exist) and on a fresh one (where SCHEMA already
 * created them).
 */
const MIGRATE_V2_COLUMNS = `
  ALTER TABLE memory_nodes ADD COLUMN valid_to TEXT;
`;

const MIGRATE_V2_BACKFILL = `
  UPDATE memory_nodes SET valid_to = invalidated_at
   WHERE valid_to IS NULL AND invalidated_at IS NOT NULL;

  UPDATE memory_nodes
     SET recorded_at = COALESCE(
       (SELECT c.created_at FROM memory_commits c WHERE c.id = memory_nodes.created_commit),
       valid_from
     )
   WHERE recorded_at IS NULL OR recorded_at = '';
`;

/**
 * Both clocks get an index, created after the columns exist.
 *
 * They live here rather than in SCHEMA because `CREATE INDEX IF NOT EXISTS` is not tolerant of a
 * missing column: on a v1 file it raises "no such column: valid_to" and aborts the whole
 * migration transaction, which is exactly the failure the test caught.
 */
// Cover Studio's grouped activity query without indexing message text.
// Optional indexes only, older read-only databases keep their query path.
const STUDIO_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_studio_activity ON memory_nodes(session_id, recorded_at, valid_from, valid_to)
    WHERE archived_at IS NULL AND invalidated_at IS NULL AND is_guardrail=0;
  CREATE INDEX IF NOT EXISTS idx_studio_expiry ON memory_nodes(valid_to) WHERE valid_to IS NOT NULL;
`;
const MIGRATE_V2_INDEXES = `
  CREATE INDEX IF NOT EXISTS idx_nodes_valid ON memory_nodes(valid_from, valid_to);
  CREATE INDEX IF NOT EXISTS idx_nodes_recorded ON memory_nodes(recorded_at);
`;

/**
 * Why the FTS index is populated by hand rather than by triggers.
 *
 * Triggers would fire on rollback too, and rollback restores `memory_nodes` rows whose FTS
 * entries were never removed. Hand-syncing in one place means there is exactly one code
 * path that can desynchronise the index, and `reindex()` exists to repair it.
 */
export class Store {
  readonly db: Database.Database;
  private readonly embeddingSecurity: boolean;
  private readonly omitSealedFtsText: boolean;
  readonly quantizedEmbeddings: boolean;
  readonly wholeFileKey: Buffer | null;

  /**
   * Whether this database actually has a queryable memory_fts table.
   *
   * PROBED BY QUERYING THE TABLE, not by counting sqlite_master, and that is the third attempt at this. Counting the
   * catalogue was unreliable on the one path that matters: `SCHEMA` creates `memory_fts` and the optional drop removes it
   * in the same transaction, and the count then reported the table as present while `reindex()` immediately failed with
   * `no such table: memory_fts`. A `SELECT` against the table answers the only question the callers actually have -- can I
   * prepare a statement against it -- with no interpretation in between.
   */
  private probeFts(): boolean {
    try {
      this.db.prepare("SELECT COUNT(*) AS n FROM memory_fts").get();
      return true;
    } catch {
      return false;
    }
  }
  constructor(options: StorageOptions) {
    this.omitSealedFtsText = options.encryptionKey !== undefined && options.fullTextIndex === false;
    this.quantizedEmbeddings = options.embeddingStorage === "int8";
    this.wholeFileKey = options.path === ":memory:" ? null : options.fileKey === undefined ? databaseFileKey() : options.fileKey;
    if (options.readonly) {
      this.db = openDatabase(resolve(options.path), { readonly: true, fileMustExist: true }, this.wholeFileKey);
    } else if (options.path !== ":memory:") {
      const resolved = resolve(options.path);
      const dir = dirname(resolved);
      if (options.migrate !== false) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        try {
          closeSync(openSync(resolved, "wx", 0o600));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      // Several local agents can contend for one writer. Wait out short
      // stalls in SQLite itself, without resubmitting an uncertain write.
      this.db = openDatabase(resolved, {
        fileMustExist: options.migrate === false,
        timeout: options.nonBlockingOpen ? 0 : 10_000,
      }, this.wholeFileKey);
    } else {
      this.db = openDatabase(":memory:", {}, options.fileKey ?? null);
    }

    let checkingSchema = Boolean(options.nonBlockingOpen && !options.readonly && options.migrate !== false);
    try {
      this.db.pragma("foreign_keys = ON");

      if (!options.readonly && options.migrate !== false) {
        // A current database normally needs no DDL. Reading the schema in one
        // snapshot also lets a cold tenant open while another process writes.
        // Recheck the version under the writer lock on every migration path.
        const ready = this.db.prepare(`
          SELECT 1 FROM pragma_user_version
          WHERE user_version = ? AND (
            SELECT COUNT(*) FROM sqlite_schema
            WHERE type = 'index' AND tbl_name = 'memory_nodes'
              AND name IN ('idx_studio_activity', 'idx_studio_expiry')
          ) = 2
        `).get(STORAGE_SCHEMA_VERSION);
        if (!ready) this.db.transaction(() => {
          checkingSchema = false;
          const version = this.db.pragma("user_version", { simple: true }) as number;
          if (version > STORAGE_SCHEMA_VERSION) {
            throw new Error(`Database schema ${version} is newer than this CortexDB (supports ${STORAGE_SCHEMA_VERSION})`);
          }
          if (version === STORAGE_SCHEMA_VERSION) {
            this.db.exec(STUDIO_INDEXES);
            return;
          }

          if (version === 2 || version === 3) {
            if (version === 2) this.db.exec(EMBEDDING_SECURITY_SCHEMA);
            const columns = this.db.pragma("table_info(memory_nodes)") as { name: string }[];
            if (!columns.some(({ name }) => name === "archived_at")) {
              this.db.exec("ALTER TABLE memory_nodes ADD COLUMN archived_at TEXT");
            }
            this.db.exec(STUDIO_INDEXES);
            this.db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION}`);
            return;
          }
          this.db.exec(SCHEMA);

          // ---------------------------------------------------------------- the optional FTS table
          //
          // `SCHEMA` creates `memory_fts` unconditionally, because a database that later wants the
          // benchmark baseline should not need a migration to get it. When the caller has said they do
          // not want it, the table is dropped here, immediately after creation and while it is still
          // empty -- so this never destroys indexed text, only the empty structure.
          //
          // `CREATE VIRTUAL TABLE ... IF NOT EXISTS` above means a database that ALREADY has the table
          // keeps it. Dropping here would therefore delete real data on an existing file, so the drop is
          // conditional on the table being empty as well as on the option. Retain legacy rows in
          // mixed databases. Encrypted writes with indexing disabled keep only an ID in this table.
          if (options.fullTextIndex === false) {
            const ftsCount = this.db
              .prepare("SELECT COUNT(*) AS n FROM memory_fts")
              .get() as { n: number };
            if (ftsCount.n === 0) this.db.exec("DROP TABLE IF EXISTS memory_fts");
          }

          // ---------------------------------------------------------------- is there an FTS table?
          //
          // THREE EARLIER PLACEMENTS OF THIS WERE WRONG, and each one failed its own way:
          //   1. after `if (version === STORAGE_SCHEMA_VERSION) return;` -- an up-to-date database returned first, so the
          //      flag stayed `true` with no table present;
          //   2. at the top of the try block -- unconditional, but BEFORE `db.exec(SCHEMA)`, so a fresh database resolved
          //      it to `false` and the DEFAULT configuration then maintained no index at all;
          //   3. after `db.exec(SCHEMA)` but past the `reindex()` call below -- so `reindex` ran with the flag still
          //      `true` and threw `no such table: memory_fts` from inside the constructor.
          //
          // The requirement is narrow and must be exact: after the schema exists, after the optional drop, before any
          // caller of the flag -- and outside every branch, because a read-only open is a legitimate way to read a file
          // and it never enters the migrate branch at all.
          //
          // Asking the DATABASE rather than the option is deliberate: a file that already has the index and is opened
          // with fullTextIndex:false keeps it (the drop is conditional on emptiness), so the two can disagree and the
          // file is the authority.
          // The flag is resolved once, at the end of the constructor, after this transaction commits. See the block there.

          const columns = this.db.pragma("table_info(memory_commits)") as { name: string }[];
          if (!columns.some((column) => column.name === "reverted")) {
            this.db.exec(`
              ALTER TABLE memory_commits ADD COLUMN reverted INTEGER NOT NULL DEFAULT 0;
              ALTER TABLE memory_commits ADD COLUMN rollback_format INTEGER NOT NULL DEFAULT 1;
              UPDATE memory_commits SET reverted = 1 WHERE message LIKE '% [reverted]';
            `);
            this.reindex();
          }
          const nodeColumns = (this.db.pragma("table_info(memory_nodes)") as { name: string }[])
            .map((column) => column.name);
          // v1's ID ledger is a separate concern from the two clocks, so it is keyed on the
          // table actually being absent rather than on the schema version. Keying it on the
          // version made a half-migrated file -- columns dropped but ledger present -- fail
          // with "table memory_ids already exists" instead of converging.
          const hasIdLedger = this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_ids'")
            .get() !== undefined;
          if (!hasIdLedger) this.db.exec(MIGRATE_V1);
          // Two separate conditionals, because a fresh database already has both columns from
          // SCHEMA and only a v1 file needs them added. Adding the index before the column
          // exists is also why the indexes are created here rather than in SCHEMA: an
          // `IF NOT EXISTS` index over a missing column still fails.
          if (!nodeColumns.includes("valid_to")) this.db.exec("ALTER TABLE memory_nodes ADD COLUMN valid_to TEXT");
          if (!nodeColumns.includes("recorded_at")) {
            this.db.exec("ALTER TABLE memory_nodes ADD COLUMN recorded_at TEXT NOT NULL DEFAULT ''");
          }
          // Module 09: a memory type with its own lifecycle. Added conditionally, the same way, because a
          // fresh database gets it from SCHEMA and only an older file needs the ALTER.
          //
          // Existing rows backfill to EMPTY rather than to a guessed type. `typeOf()` reads an empty value as
          // SEMANTIC, and choosing a type for a row whose prose nobody re-read would be inventing a lifecycle
          // decision. The empty value also makes "this row predates typing" visible to an audit.
          if (!nodeColumns.includes("memory_type")) {
            this.db.exec("ALTER TABLE memory_nodes ADD COLUMN memory_type TEXT NOT NULL DEFAULT ''");
          }
          // Module 18: the same conditional shape, because a fresh database gets the column from SCHEMA and only an older
          // file needs the ALTER. NULL means not archived, which is what every existing row is.
          if (!nodeColumns.includes("archived_at")) {
            this.db.exec("ALTER TABLE memory_nodes ADD COLUMN archived_at TEXT");
          }
          this.db.exec(MIGRATE_V2_BACKFILL);
          this.db.exec(MIGRATE_V2_INDEXES);
          this.db.exec(STUDIO_INDEXES);
          if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'memory_embedding_security'").get()) {
            this.db.exec(EMBEDDING_SECURITY_SCHEMA);
          }
          this.db.pragma(`user_version = ${STORAGE_SCHEMA_VERSION}`);
        }).immediate();

        checkingSchema = false;
        this.db.pragma("journal_mode = WAL");
        this.db.pragma("synchronous = FULL");
      }

      // ---------------------------------------------------------------- is there an FTS table?
      //
      // ONE AUTHORITATIVE RESOLUTION, AFTER EVERY BRANCH AND AFTER THE TRANSACTION COMMITS.
      //
      // Four earlier placements failed, each differently, and between them they are the whole lesson:
      //   1. after `if (version === STORAGE_SCHEMA_VERSION) return;` -> an up-to-date file never reached it, so the flag kept
      //      `true` while the file had no table, and every writer prepared statements against nothing.
      //   2. at the top of the try block -> unconditional, but BEFORE `db.exec(SCHEMA)`, so a fresh database resolved `false`
      //      and the DEFAULT configuration then maintained no index at all.
      //   3. after the schema but before `reindex()` -> right for the migrate path, wrong for read-only opens, which never
      //      enter that branch.
      //   4. probing `sqlite_master` from inside the transaction that creates AND drops the table -> the connection's schema
      //      cache still reported the table present, so `reindex()` threw `no such table: memory_fts` from the constructor.
      //
      // Both the POSITION and the PROBE had to be right; fixing one alone still failed. Resolving here means the answer
      // describes the finished file. `probeFts` asks the table directly rather than the catalogue, because the only question
      // the callers have is whether a statement can be prepared against it.
      //
      // Asking the file rather than the option is deliberate: a file that already has the index and is opened with
      // `fullTextIndex:false` keeps it (the drop is conditional on emptiness), so the two can legitimately disagree.
      this.ftsEnabled = this.probeFts();

      // THE KEY IS VALIDATED AGAINST THE FILE, not merely stored.
      //
      // Opening an encrypted database without a key would otherwise read ciphertext as text and rank it: the ranking would
      // silently return garbage, which is the failure mode this whole line exists to prevent. Opening a PLAINTEXT database with
      // a key is fine -- mixed values pass through decryption unchanged -- so only the one direction is refused here.
      if (options.encryptionKey !== undefined && options.encryptionKey.length !== 32) {
        throw new Error(`encryptionKey must be 32 bytes, got ${options.encryptionKey.length}`);
      }
      this.encryptionKey = options.encryptionKey;
      this.embeddingSecurity = this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_embedding_security'",
      ).get() !== undefined;
      if (this.embeddingSecurity) {
        prepareEmbeddingEncryption(this.db, this.encryptionKey, !options.readonly && options.migrate !== false);
      } else if (this.encryptionKey && !options.readonly) {
        throw new Error("Open this database with schema migration enabled before using encryption");
      }
      if (this.encryptionKey === undefined) {
        const encrypted = this.db
          .prepare("SELECT COUNT(*) AS n FROM memory_nodes WHERE content LIKE 'cdbe1:%'")
          .get() as { n: number };
        if (encrypted.n > 0) {
          throw new Error(
            `this database has ${encrypted.n} encrypted fact(s) but no key was supplied. Set CORTEXDB_ENCRYPTION_KEY or pass ` +
              `StorageOptions.encryptionKey. Opening it without one would serve ciphertext to the ranking.`,
          );
        }
      }
      if (options.nonBlockingOpen && !options.readonly && options.path !== ":memory:") {
        this.db.pragma("busy_timeout = 10000");
      }
    } catch (error) {
      this.db.close();
      if (checkingSchema && (error as { code?: string })?.code === "SQLITE_BUSY") throw new SchemaLockBusy();
      throw error;
    }
  }

  /** A previously allocated ID stays reserved even if its creation was rolled back. */
  private idSelect?: Database.Statement;

  hasAllocatedId(id: string): boolean {
    this.idSelect ??= this.db.prepare("SELECT 1 FROM memory_ids WHERE id = ?");
    return this.idSelect.get(id) !== undefined;
  }

  writeRequest(requestId: string): {
    fingerprint: string; commit_id: number; hash: string; reverted: number; result_json: string;
  } | undefined {
    const row = this.db.prepare(`
      SELECT r.fingerprint, r.commit_id, c.hash, c.reverted, r.result_json, c.message,
             c.rollback_format, o.target_kind, o.op, o.target_id, o.before_json, o.after_json,
             (SELECT COUNT(*) FROM commit_ops q WHERE q.commit_id=r.commit_id AND q.seq=0) AS first_count
      FROM memory_write_requests r
      LEFT JOIN memory_commits c ON c.id = r.commit_id
      LEFT JOIN commit_ops o ON o.commit_id=c.id AND o.seq=0
      WHERE r.request_id = ?
    `).get(requestId) as (NonNullable<ReturnType<Store["writeRequest"]>> & {
      message: string | null; rollback_format: number | null; target_kind: string; op: string;
      target_id: string; before_json: string | null; after_json: string | null; first_count: number;
    }) | undefined;
    if (!row) return undefined;
    if (!validWriteReceipt(row.result_json) || !validStoredWriteFingerprint(row.fingerprint, row.after_json) || row.first_count !== 1 ||
        !row.message?.startsWith("upsert ") ||
        !validReceiptOperation(row.commit_id, row.target_kind, row.op, row.target_id, row.after_json) ||
        (row.rollback_format === 2 && !validRollbackOperation(row.op, row.target_kind, row.target_id, row.before_json, row.after_json))) {
      throw new Error("Stored idempotent write receipt is invalid; check the database integrity");
    }
    const { fingerprint, commit_id, hash, reverted, result_json } = row;
    return { fingerprint, commit_id, hash, reverted, result_json };
  }

  saveWriteRequest(requestId: string, fingerprint: string, commitId: number, resultJson: string): void {
    // New writes cannot create erasure markers; only the confirmed erase
    // transaction replaces an existing verifier with that marker.
    if (!validWriteReceipt(resultJson) || !validStoredWriteFingerprint(fingerprint, null)) {
      throw new Error("Invalid idempotent write receipt");
    }
    this.db.prepare(`
      INSERT INTO memory_write_requests (request_id, fingerprint, commit_id, result_json)
      VALUES (?, ?, ?, ?)
    `).run(requestId, fingerprint, commitId, resultJson);
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- nodes

  private nodeUpsert?: Database.Statement;
  private nodeSelect?: Database.Statement;
  /** Whether the database actually has a memory_fts table. See StorageOptions.fullTextIndex. */
  private ftsEnabled = true;
  /** Set when the caller asked for encryption; undefined means values are stored as given. See StorageOptions.encryptionKey. */
  private encryptionKey: Buffer | undefined;

  /**
   * Whether a key is in use, for reporting. Deliberately a boolean and not the key: a getter that returned the Buffer would make
   * it trivial for any diagnostic or log line to capture the key material.
   */
  get encryptionKeyPresent(): boolean {
    return this.encryptionKey !== undefined;
  }

  /**
   * The key, for a caller that has to seal a value the STORE does not own -- the commit ledger writes JSON images in
   * `MemoryService`, and those carry the pre-write text of the same facts this class encrypts.
   *
   * A getter rather than a public field, and deliberately narrow: the coverage report uses `encryptionKeyPresent` above so it
   * never holds key material, and this one exists only because an image is a whole row rather than a string this class writes.
   */
  get encryptionKeyForLedger(): Buffer | undefined {
    return this.encryptionKey;
  }

  /** Call inside a write transaction before storing encrypted data outside memory_nodes. */
  verifyCurrentKey(): void {
    if (this.embeddingSecurity) verifyEmbeddingKey(this.db, this.encryptionKey);
  }
  private ftsDelete?: Database.Statement;
  private ftsInsert?: Database.Statement;

  upsertNode(node: Record<string, unknown>, previous = this.getNode(String(node.id))): void {
    // Unkeyed opens check this prefix using SQLite's case-insensitive LIKE.
    // Accepting it as plaintext would make the whole store fail on its next open.
    if (!this.encryptionKey && /^cdbe1:/i.test(String(node.content ?? ""))) {
      throw new Error("Unencrypted memory content begins with a reserved ciphertext prefix");
    }
    this.nodeUpsert ??= this.db.prepare(
      `INSERT INTO memory_nodes
         (id, content, valid_from, valid_to, recorded_at, invalidated_at, source_authority, alpha,
          validation_count, last_activated_at, is_guardrail, session_id, topic, memory_type, created_commit)
       VALUES
         (@id, @content, @valid_from, @valid_to, @recorded_at, @invalidated_at, @source_authority, @alpha,
          @validation_count, @last_activated_at, @is_guardrail, @session_id, @topic, @memory_type, @created_commit)
       ON CONFLICT(id) DO UPDATE SET
         content = excluded.content,
         valid_from = excluded.valid_from,
         valid_to = excluded.valid_to,
         recorded_at = excluded.recorded_at,
         invalidated_at = excluded.invalidated_at,
         source_authority = excluded.source_authority,
         alpha = excluded.alpha,
         validation_count = excluded.validation_count,
         last_activated_at = excluded.last_activated_at,
         is_guardrail = excluded.is_guardrail,
         session_id = excluded.session_id,
         topic = excluded.topic,
         memory_type = excluded.memory_type,
         created_commit = excluded.created_commit`
    );
    // A caller that does not know about memory_type gets an empty string rather than a missing bind, because
    // better-sqlite3 rejects a statement whose named parameters are absent -- and every diagnostic script and
    // test fixture predates this column.
    //
    // ENCRYPTION HAPPENS HERE, in the ONE place a node's text reaches the database. Measured first: with
    // `fullTextIndex:false` and `redactLedgerContent:true` the exhaustive scan finds the text in exactly one column,
    // `memory_nodes.content`, so encrypting at this single write point covers the whole database -- no FTS copy, no
    // ledger copy. The value written is ciphertext with a version prefix; `decryptRow` reverses it on the way out.
    this.verifyCurrentKey();
    const row = this.encryptionKey === undefined ? node : { ...node, content: encryptText(String(node.content ?? ""), this.encryptionKey) };
    this.nodeUpsert.run({ memory_type: "", ...row });

    if (!this.ftsEnabled) return;
    if (previous?.content === node.content && !this.omitSealedFtsText) return;
    if (previous) {
      this.ftsDelete ??= this.db.prepare("DELETE FROM memory_fts WHERE id = ?");
      this.ftsDelete.run(node.id);
    }
    this.ftsInsert ??= this.db.prepare("INSERT INTO memory_fts (id, content) VALUES (?, ?)");
    // A legacy index must retain one entry per ID for db-check and backup.
    // Never copy a newly sealed value to the plaintext FTS5 shadow tables.
    this.ftsInsert.run(node.id, this.omitSealedFtsText ? "" : ftsContent(String(node.content)));
  }

  /**
   * Close a fact's VALID time.
   *
   * Separate from `invalidateNode` because they are different clocks. This says "the world
   * changed at this instant"; invalidateNode says "we stopped holding this as our current
   * record". A supersession sets both, but at different instants whenever a correction is
   * backdated, and a plain expiry (`valid_to` only) is a legitimate state: the fact was true
   * until Friday and we never learned anything to replace it.
   */
  expireNode(id: string, validTo: string): void {
    this.db.prepare("UPDATE memory_nodes SET valid_to = ? WHERE id = ?").run(validTo, id);
  }

  invalidateNode(id: string, invalidatedAt: string): void {
    this.db
      .prepare("UPDATE memory_nodes SET invalidated_at = ? WHERE id = ?")
      .run(invalidatedAt, id);
  }

  /**
   * Set or clear a fact's archive marker.
   *
   * ARCHIVING IS NOT INVALIDATION, and this is the whole reason the column exists separately. An invalidated fact stopped being
   * true; an archived one is still true and still listed by `history` and `getNode`, it simply stops being a candidate for
   * retrieval. Merging the two would leave `history` unable to say which of the two happened to a fact.
   *
   * `null` un-archives, which is why the parameter is nullable rather than there being a second method: restoring a fact to the
   * search surface must not need a different code path from archiving it, or the two drift.
   */
  setArchived(id: string, archivedAt: string | null): void {
    this.db.prepare("UPDATE memory_nodes SET archived_at = ? WHERE id = ?").run(archivedAt, id);
  }

  /** How many facts are archived, for a report that must not guess. */
  archivedCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM memory_nodes WHERE archived_at IS NOT NULL").get() as { n: number }).n;
  }

  /**
   * Decrypt a row's text on the way out.
   *
   * The single counterpart to the encryption in `upsertNode`: every read path in this file goes through `getNode`,
   * `allNodes` or `findNodes`, and each of them ends here. A read path added elsewhere that calls the raw statement instead
   * would return ciphertext to the ranking, which is why the three callers are named above rather than left implicit.
   *
   * A row whose text is NOT prefixed passes through unchanged, so a plaintext database opened with a key still reads, and a
   * partially migrated one does too. A prefixed value that fails to authenticate RAISES -- served garbage would be ranked as
   * memory, which is worse than a failure.
   */
  private decryptRow<T extends Record<string, unknown> | undefined>(row: T): T {
    if (this.encryptionKey === undefined || row === undefined) return row;
    const content = row.content;
    if (typeof content !== "string") return row;
    return { ...row, content: decryptText(content, this.encryptionKey) } as T;
  }

  getNode(id: string): Record<string, unknown> | undefined {
    this.nodeSelect ??= this.db.prepare("SELECT * FROM memory_nodes WHERE id = ?");
    return this.decryptRow(
      this.nodeSelect.get(id) as
        | Record<string, unknown>
        | undefined,
    );
  }

  activeGuardrailRows(): Record<string, unknown>[] {
    const rows = this.db.prepare("SELECT * FROM memory_nodes WHERE is_guardrail != 0 AND invalidated_at IS NULL ORDER BY id")
      .all() as Record<string, unknown>[];
    return rows.filter(({ archived_at }) => archived_at == null).map((row) => this.decryptRow(row));
  }

  private archiveColumn: boolean | undefined;

  private hasArchiveColumn(): boolean {
    return this.archiveColumn ??= (this.db.pragma("table_info(memory_nodes)") as { name: string }[])
      .some(({ name }) => name === "archived_at");
  }

  /** Studio can suspend a whole conversation, including later arrivals. Read
   * the optional table inside the corpus transaction, never cache its absence
   * across connections. Guardrails remain effective in every session. */
  pausedSessions(): Map<string,string> {
    if(!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_paused'").get())return new Map();
    return new Map(this.db.prepare("SELECT id,paused_at FROM studio_paused").raw().all() as [string,string][]);
  }

  corpusNodes(paused=this.pausedSessions()): Record<string, unknown>[] {
    if (!this.hasArchiveColumn()) return this.allNodes();
    const visible=paused.size?" AND NOT EXISTS (SELECT 1 FROM studio_paused p WHERE p.id=memory_nodes.session_id)":"";
    const rows = this.db.prepare(`SELECT * FROM memory_nodes WHERE archived_at IS NULL
      AND (is_guardrail=1 OR (session_id NOT GLOB 'scoped-task:*'${visible})) ORDER BY id`).all() as Record<string, unknown>[];
    if (this.encryptionKey !== undefined) {
      for (let i = 0; i < rows.length; i++) rows[i] = this.decryptRow(rows[i]);
    }
    return rows;
  }

  corpusEdges(paused=this.pausedSessions()): Record<string, unknown>[] {
    if (!this.hasArchiveColumn()) return this.allEdges();
    return this.db.prepare(`
      SELECT edge.* FROM memory_edges AS edge
      JOIN memory_nodes AS origin ON origin.id = edge.from_id
      JOIN memory_nodes AS dest ON dest.id = edge.to_id
      WHERE origin.archived_at IS NULL AND dest.archived_at IS NULL
        AND (origin.is_guardrail = 1 OR origin.session_id NOT GLOB 'scoped-task:*')
        AND (dest.is_guardrail = 1 OR dest.session_id NOT GLOB 'scoped-task:*')
        ${paused.size?`AND (origin.is_guardrail=1 OR NOT EXISTS (SELECT 1 FROM studio_paused p WHERE p.id=origin.session_id))
          AND (dest.is_guardrail=1 OR NOT EXISTS (SELECT 1 FROM studio_paused p WHERE p.id=dest.session_id))`:""}
      ORDER BY edge.id
    `).all() as Record<string, unknown>[];
  }

  allNodes(includeInvalidated = true): Record<string, unknown>[] {
    const sql = includeInvalidated
      ? "SELECT * FROM memory_nodes ORDER BY id"
      : "SELECT * FROM memory_nodes WHERE invalidated_at IS NULL ORDER BY id";
    const rows = this.db.prepare(sql).all() as Record<string, unknown>[];
    // This is the corpus read: `MemoryService.indexed` builds from it and every ranking in the product is served from the
    // result. Decrypting here rather than in the engine keeps the engine unaware that encryption exists.
    return this.encryptionKey === undefined ? rows : rows.map((row) => this.decryptRow(row));
  }

  deleteNode(id: string): void {
    const remove = () => {
      const predecessors = redirectPredecessors(this.db,id);
      this.db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(id, id);
      this.db.prepare("DELETE FROM memory_nodes WHERE id = ?").run(id);
      if (this.ftsEnabled) this.db.prepare("DELETE FROM memory_fts WHERE id = ?").run(id);
      for (const predecessor of predecessors) reconcileRedirectSource(this.db,predecessor);
    };
    if (this.db.inTransaction) remove();
    else this.db.transaction(remove).immediate();
  }

  // ---------------------------------------------------------------- edges

  upsertEdge(edge: {
    from_id: string;
    to_id: string;
    kind: string;
    weight?: number;
    coactivation_count?: number;
  }): number {
    return this.ensureEdge(edge).id;
  }

  private ensureEdge(edge: { from_id: string; to_id: string; kind: string; weight?: number; coactivation_count?: number }) {
    const inserted = this.db.prepare(`
      INSERT INTO memory_edges (from_id, to_id, kind, weight, coactivation_count) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(from_id, to_id, kind) DO NOTHING
      RETURNING id
    `).get(edge.from_id, edge.to_id, edge.kind, edge.weight ?? 1, edge.coactivation_count ?? 0) as { id: number } | undefined;
    if (inserted) return { id: inserted.id, created: true };
    const existing = this.db.prepare(`
      SELECT id FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = ?
    `).get(edge.from_id, edge.to_id, edge.kind) as { id: number };
    return { id: existing.id, created: false };
  }

  recordEdgeInsert(
    commit: ReturnType<Store["beginCommit"]>,
    edge: Parameters<Store["upsertEdge"]>[0],
  ): { id: number; created: boolean } {
    const result = this.ensureEdge(edge);
    if (result.created) {
      commit.record({
        seq: 0,
        op: "insert",
        target_kind: "edge",
        target_id: String(result.id),
        before_json: null,
        after_json: JSON.stringify(this.getEdge(result.id)),
      });
    }
    return result;
  }

  allEdges(): Record<string, unknown>[] {
    return this.db.prepare("SELECT * FROM memory_edges ORDER BY id").all() as Record<
      string,
      unknown
    >[];
  }

  getEdge(id: number): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM memory_edges WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
  }

  deleteEdge(id: number): void {
    const remove = () => {
      const edge = this.getEdge(id);
      this.db.prepare("DELETE FROM memory_edges WHERE id = ?").run(id);
      // A link-only rollback leaves both endpoints in place, so node foreign
      // keys cannot remove this redirect. Reconcile this predecessor only.
      if (edge?.kind === "REPLACED_BY") reconcileRedirectSource(this.db,String(edge.from_id));
    };
    if (this.db.inTransaction) remove();
    else this.db.transaction(remove).immediate();
  }

  // ---------------------------------------------------------------- commits

  /**
   * Open a commit. Operations recorded against it are replayed in reverse by `rollback`.
   *
   * The hash is derived from the parent plus the message plus a monotonic counter. It is
   * not a content hash of the whole database -- that would require hashing everything on
   * every write. It is a stable identity for the commit, which is what `rollback` needs.
   */
  beginCommit(message: string): { commitId: number; hash: string; record: (op: Omit<CommitOp, "id" | "commit_id">) => void } {
    const parent = this.db
      .prepare("SELECT id FROM memory_commits ORDER BY id DESC LIMIT 1")
      .get() as { id: number } | undefined;

    const createdAt = new Date().toISOString();
    const counter = ((parent?.id ?? 0) + 1).toString().padStart(6, "0");

    // A short deterministic digest of message + parent, so two commits with the same
    // message at different points in history are distinguishable.
    let h = 0x811c9dc5;
    const source = `${parent?.id ?? 0}:${message}:${createdAt}`;
    for (let i = 0; i < source.length; i++) {
      h ^= source.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    const hash = `${counter}-${h.toString(16).padStart(8, "0")}`;

    const info = this.db
      .prepare(
        "INSERT INTO memory_commits (hash, message, created_at, parent_id, rollback_format) VALUES (?, ?, ?, ?, 2)"
      )
      .run(hash, message, createdAt, parent?.id ?? null);

    const commitId = Number(info.lastInsertRowid);

    let seq = 0;
    const insert = this.db.prepare(
      `INSERT INTO commit_ops (commit_id, seq, op, target_kind, target_id, before_json, after_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );

    const record = (op: Omit<CommitOp, "id" | "commit_id">) => {
      insert.run(
        commitId,
        seq++,
        op.op,
        op.target_kind,
        op.target_id,
        op.before_json,
        op.after_json
      );
    };

    return { commitId, hash, record };
  }

  log(limit = 50): CommitRow[] {
    return this.db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM commit_ops o WHERE o.commit_id = c.id) AS op_count
         FROM memory_commits c ORDER BY c.id DESC LIMIT ?`
      )
      .all(limit) as CommitRow[];
  }

  commitOps(commitId: number): CommitOp[] {
    return this.db
      .prepare("SELECT * FROM commit_ops WHERE commit_id = ? ORDER BY seq")
      .all(commitId) as CommitOp[];
  }

  commitEntry(id: number): CommitRow | undefined {
    return this.db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM commit_ops o WHERE o.commit_id = c.id) AS op_count
       FROM memory_commits c WHERE c.id = ?`,
    ).get(id) as CommitRow | undefined;
  }

  /**
   * Roll back to the state as of `commitId`, INCLUSIVE.
   *
   * Everything committed after `commitId` is undone by replaying its operations in reverse
   * order, newest commit first. Then `commitId`'s own operations are undone, restoring the
   * state that existed just before it. Undone commits are marked so `log` can show that
   * they were reverted rather than deleted.
   */
  rollback(commitId: number): { undone: number; ops: number } {
    return this.db.transaction(() => {
      const affected = this.rollbackCandidates(commitId);
      let ops = 0;
      const markReverted = this.db.prepare(
        "UPDATE memory_commits SET reverted = 1, message = message || ' [reverted]' WHERE id = ?"
      );

      for (const { id } of affected) {
        const recorded = this.commitOps(id);

        for (let i = recorded.length - 1; i >= 0; i--) {
          const entry = recorded[i];
          ops++;
          // Even a legacy update cannot mean deletion just because its before-image is missing.
          if (entry.op !== "insert" && !entry.before_json) {
            throw new Error(`Commit ${id} is missing a rollback before-image; restore a verified backup`);
          }

          if (entry.target_kind === "node") {
            if (entry.op === "insert") {
              // The row did not exist before: remove it.
              this.deleteNode(entry.target_id);
            } else {
              const before = entry.before_json ? JSON.parse(entry.before_json) : null;
              if (before) {
                // A before-image is the only proof of the old value. Even
                // when forward ledger images omit text, the previous content
                // must be present (sealed when encrypted). Never use the
                // current row as a substitute for unknown previous text.
                if (typeof before.content !== "string") {
                  throw new Error(`Commit ${id} is missing prior node content; exact rollback requires a verified backup`);
                }
                if (this.encryptionKey !== undefined && isEncrypted(before.content)) {
                  before.content = decryptText(before.content, this.encryptionKey);
                }
                this.upsertNode(before);
                if (Object.hasOwn(before, "archived_at")) this.setArchived(entry.target_id, before.archived_at ?? null);
              } else {
                this.deleteNode(entry.target_id);
              }
            }
          } else if (entry.target_kind === "edge") {
            const edgeId = Number(entry.target_id);

            if (entry.op === "insert") {
              this.deleteEdge(edgeId);
            } else if (entry.before_json) {
              // Edges are updated (weight, count) rather than replaced; restore in place.
              const before = JSON.parse(entry.before_json) as Record<string, unknown>;
              this.db
                .prepare(
                  "UPDATE memory_edges SET weight = ?, coactivation_count = ? WHERE id = ?"
                )
                .run(before.weight, before.coactivation_count, edgeId);
            }
          }
        }
      }

      for (const { id } of affected) markReverted.run(id);
      return { undone: affected.length, ops };
    }).immediate();
  }

  rollbackCandidates(commitId: number): { id: number; message: string }[] {
    const target = this.db.prepare("SELECT 1 FROM memory_commits WHERE id = ?").get(commitId);
    if (!target) throw new Error(`no commit with id ${commitId}`);

    const unsupported = this.db.prepare(`
      SELECT id FROM memory_commits WHERE id >= ? AND
        (rollback_format NOT IN (1,2) OR reverted NOT IN (0,1)) LIMIT 1
    `).get(commitId) as { id: number } | undefined;
    if (unsupported) throw new Error(`Commit ${unsupported.id} has an unsupported rollback format or state`);

    const legacy = this.db.prepare(`
      SELECT c.id FROM memory_commits c JOIN commit_ops o ON o.commit_id = c.id
      WHERE c.id >= ? AND c.reverted = 0
        AND c.rollback_format = 1 AND (
          (o.target_id LIKE 'bulk:%' AND o.before_json IS NULL AND o.after_json IS NULL)
          OR (c.message LIKE 'upsert % (replaces %' AND o.op = 'update' AND o.target_kind = 'node')
        )
      ORDER BY c.id DESC LIMIT 1
    `).get(commitId) as { id: number } | undefined;
    if (legacy) throw new Error(`Commit ${legacy.id} has incomplete legacy operation history; exact rollback requires a backup`);

    this.db.function("cortexdb_has_prior_node_content", { deterministic: true },
      (before: string | null) => Number(hasPriorNodeContent(before)));
    const legacyMissingBefore = this.db.prepare(`
      SELECT c.id FROM memory_commits c JOIN commit_ops o ON o.commit_id=c.id
      WHERE c.id >= ? AND c.reverted=0 AND c.rollback_format=1 AND o.op <> 'insert'
        AND (o.before_json IS NULL OR (o.target_kind='node' AND cortexdb_has_prior_node_content(o.before_json)=0))
      LIMIT 1
    `).get(commitId) as { id: number } | undefined;
    if (legacyMissingBefore) {
      throw new Error(`Commit ${legacyMissingBefore.id} has incomplete legacy before-image; exact rollback requires a verified backup`);
    }

    // Validate before preview and again inside rollback's transaction. A
    // missing update image used to act as an instruction to DELETE the live row.
    // A mismatched target/image ID could instead restore over unrelated memory.
    this.db.function("cortexdb_valid_rollback_op", { deterministic: true }, (
      op: string, kind: string, target: string, before: string | null, after: string | null,
    ) => Number(validRollbackOperation(op, kind, target, before, after)));
    const bad = this.db.prepare(`
      SELECT c.id FROM memory_commits c JOIN commit_ops o ON o.commit_id=c.id
      WHERE c.id >= ? AND c.reverted=0 AND c.rollback_format=2
        AND cortexdb_valid_rollback_op(o.op,o.target_kind,o.target_id,o.before_json,o.after_json)=0
      LIMIT 1
    `).get(commitId) as { id: number } | undefined;
    if (bad) throw new Error(`Commit ${bad.id} has an invalid rollback operation image; restore a verified backup`);
    const scrubbed = this.db.prepare(`
      SELECT c.id FROM memory_commits c JOIN commit_ops o ON o.commit_id=c.id
      WHERE c.id >= ? AND c.reverted=0 AND o.target_kind='node'
        AND o.before_json='{"erased":true}' LIMIT 1
    `).get(commitId) as { id: number } | undefined;
    if (scrubbed) throw new Error(`Commit ${scrubbed.id} contains erased history and cannot be rolled back exactly`);

    return this.db.prepare(`
      SELECT id, message FROM memory_commits WHERE id >= ? AND reverted = 0 ORDER BY id DESC
    `).all(commitId) as { id: number; message: string }[];
  }

  /**
   * Read cached embeddings for a set of content hashes.
   *
   * Returns a Map keyed by hash. Missing entries are simply absent -- the caller embeds the
   * difference and writes it back. Deliberately not "return nulls in order": the caller has
   * to do the set arithmetic anyway to know which texts to send to the model.
   */
  loadEmbeddings(keys: string[], packed = false): Map<string, Buffer> {
    const found = new Map<string, Buffer>();
    if (keys.length === 0) return found;

    const read = packed ? (data: Buffer) => data : decodeEmbedding;
    const sealed = this.embeddingSecurity ? verifyEmbeddingKey(this.db, this.encryptionKey) : undefined;
    // Chunked so a 6,500-row corpus does not exceed SQLite's bound-parameter limit (999 by
    // default in older builds).
    const chunk = 500;
    const statement = this.db.prepare(
      `SELECT key, model, dimensions, vector, ${this.embeddingSecurity ? "encrypted" : "0 AS encrypted"}
       FROM memory_embeddings WHERE key = ?`
    );

    for (let start = 0; start < keys.length; start += chunk) {
      for (const key of keys.slice(start, start + chunk)) {
        const row = statement.get(key) as EmbeddingRow | undefined;
        if (!row) continue;
        if (row.encrypted) {
          if (!this.encryptionKey) throw new Error("An embedding is encrypted but no key was supplied");
          found.set(row.key, read(decryptEmbedding(row, this.encryptionKey), row.dimensions));
        } else {
          if (sealed) throw new Error("Plaintext embedding in an encrypted cache");
          found.set(row.key, read(Buffer.from(row.vector), row.dimensions));
        }
      }
    }

    return found;
  }

  /** Persist embeddings. Replaces an existing row for the same key. */
  saveEmbeddings(
    entries: { key: string; model: string; dimensions: number; vector: Buffer }[]
  ): number {
    if (entries.length === 0) return 0;

    const insert = this.db.prepare(this.embeddingSecurity
      ? `INSERT OR REPLACE INTO memory_embeddings (key, model, dimensions, vector, created_at, encrypted)
         VALUES (?, ?, ?, ?, ?, ?)`
      : `INSERT OR REPLACE INTO memory_embeddings (key, model, dimensions, vector, created_at)
         VALUES (?, ?, ?, ?, ?)`);
    const now = new Date().toISOString();

    const write = this.db.transaction(() => {
      if (this.embeddingSecurity) verifyEmbeddingKey(this.db, this.encryptionKey);
      for (const entry of entries) {
        const key = this.encryptionKey;
        const encoded = this.quantizedEmbeddings ? quantizeEmbedding(entry.vector, entry.dimensions) : entry.vector;
        const vector = key ? encryptEmbedding({ ...entry, vector: encoded }, key) : encoded;
        const args = [entry.key, entry.model, entry.dimensions, vector, now];
        if (this.embeddingSecurity) args.push(Number(key !== undefined));
        insert.run(...args);
      }
    });
    write.immediate();

    return entries.length;
  }

  embeddingEncryptionCoverage(): { rows: number; encrypted: boolean } {
    const encryptedColumn = this.embeddingSecurity ? "COALESCE(SUM(encrypted), 0)" : "0";
    const { rows, sealed } = this.db.prepare(
      `SELECT COUNT(*) AS rows, ${encryptedColumn} AS sealed FROM memory_embeddings`,
    ).get() as { rows: number; sealed: number };
    return { rows, encrypted: rows === sealed };
  }

  /** How many vectors are cached, and for which models. */
  embeddingStats(): { total: number; by_model: Record<string, number> } {
    const rows = this.db
      .prepare("SELECT model, COUNT(*) AS count FROM memory_embeddings GROUP BY model")
      .all() as { model: string; count: number }[];

    const by_model: Record<string, number> = {};
    let total = 0;
    for (const row of rows) {
      by_model[row.model] = Number(row.count);
      total += Number(row.count);
    }

    return { total, by_model };
  }

  /** Drop cached vectors, optionally only for one model. */
  clearEmbeddings(model?: string): number {
    const before = this.embeddingStats().total;
    if (model === undefined) {
      this.db.exec("DELETE FROM memory_embeddings");
    } else {
      this.db.prepare("DELETE FROM memory_embeddings WHERE model = ?").run(model);
    }
    return before - this.embeddingStats().total;
  }

  /** Rebuild the FTS index from the source of truth. */
  reindex(): number {
    // PROBED RATHER THAN READ FROM THE FLAG. `reindex()` is called FROM THE CONSTRUCTOR, before the flag's single authoritative
    // resolution at the end of it -- so on that one call the flag is not yet meaningful, and trusting it threw
    // `no such table: memory_fts` from inside the constructor. Asking the table costs one statement and is correct at every
    // point in the object's life, including that one.
    if (!this.probeFts()) {
      this.ftsEnabled = false;
      return 0;
    }
    this.ftsEnabled = true;
    return this.db.transaction(() => {
      // Inspect raw rows in a mixed database so rebuilding does not re-expose
      // a sealed value. Existing plaintext facts retain searchable text.
      const nodes = this.omitSealedFtsText
        ? this.db.prepare("SELECT id, content FROM memory_nodes").all() as { id: string; content: string }[]
        : this.allNodes();
      this.db.exec("DELETE FROM memory_fts");
      const insert = this.db.prepare(
        "INSERT INTO memory_fts (id, content) VALUES (?, ?)"
      );
      for (const node of nodes) {
        const text = String(node.content);
        insert.run(node.id, this.omitSealedFtsText && isEncrypted(text) ? "" : ftsContent(text));
      }
      return nodes.length;
    }).immediate();
  }

  /** Full-text search returning node ids ordered by BM25. Used by the lexical baselines. */
  ftsSearch(query: string, limit = 50): { id: string; bm25: number }[] {
    if (!this.ftsEnabled) return [];
    const tokens = [...new Set(lexicalTokens(query))];

    if (tokens.length === 0) return [];

    // Quote each token so FTS5 treats it as a literal rather than an operator.
    const match = tokens.map((token) => `"${token}"`).join(" OR ");

    try {
      const rows = this.db.transaction(() => {
        // Raw BM25 retains historical versions for baseline experiments.
        // Respect a conversation pause before LIMIT, even on an existing
        // connection which opened before Studio first created the table.
        const visible = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='studio_paused'").get()
          ? `AND NOT EXISTS (SELECT 1 FROM memory_nodes n JOIN studio_paused p ON n.session_id=p.id
                WHERE n.id=memory_fts.id AND n.is_guardrail=0)`
          : "";
        return this.db.prepare(
          `SELECT id, bm25(memory_fts) AS score FROM memory_fts
           WHERE memory_fts MATCH ? ${visible} ORDER BY score LIMIT ?`
        ).all(match, limit) as { id: string; score: number }[];
      })();
      // bm25() in SQLite returns a NEGATIVE score where more negative is better. Flip it
      // so callers always deal with "higher is better".
      return rows.map((row) => ({ id: row.id, bm25: -row.score }));
    } catch {
      // A malformed MATCH expression should degrade to no results, not throw into the
      // retrieval path.
      return [];
    }
  }

  stats(): { nodes: number; live: number; invalidated: number; edges: number; commits: number } {
    const nodes = this.db.prepare("SELECT COUNT(*) AS n FROM memory_nodes").get() as { n: number };
    const live = this.db
      .prepare("SELECT COUNT(*) AS n FROM memory_nodes WHERE invalidated_at IS NULL")
      .get() as { n: number };
    const edges = this.db.prepare("SELECT COUNT(*) AS n FROM memory_edges").get() as { n: number };
    const commits = this.db.prepare("SELECT COUNT(*) AS n FROM memory_commits").get() as {
      n: number;
    };

    return {
      nodes: nodes.n,
      live: live.n,
      invalidated: nodes.n - live.n,
      edges: edges.n,
      commits: commits.n,
    };
  }
}
