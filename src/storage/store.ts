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
 *   COMMITS ARE APPEND-ONLY. Every mutation records a row in `memory_commits` with an
 *   ordered list of operations. `rollback` replays those operations in reverse. Nothing is
 *   ever `DELETE`d by normal use, so a rollback to any earlier commit is exact.
 *
 *   FTS5 IS AN INDEX, NOT A SOURCE OF TRUTH. The FTS table is rebuilt from `memory_nodes`
 *   when it drifts, and triggers keep it in step. A corrupt index is recoverable; a corrupt
 *   source of truth is not.
 */

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface StorageOptions {
  /** Path to the SQLite file, or ":memory:" for tests and benchmarks. */
  path: string;
  /** Create the schema if missing. Off only for schema-migration tooling. */
  migrate?: boolean;
}

export interface CommitRow {
  id: number;
  hash: string;
  message: string;
  created_at: string;
  parent_id: number | null;
  op_count: number;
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
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS memory_nodes (
  id                TEXT PRIMARY KEY,
  content           TEXT NOT NULL,
  valid_from        TEXT NOT NULL,
  invalidated_at    TEXT,
  source_authority  TEXT NOT NULL DEFAULT 'AI_INFERRED',
  alpha             REAL NOT NULL DEFAULT 0.6,
  validation_count  INTEGER NOT NULL DEFAULT 0,
  last_activated_at TEXT NOT NULL,
  is_guardrail      INTEGER NOT NULL DEFAULT 0,
  session_id        TEXT NOT NULL DEFAULT '',
  topic             TEXT NOT NULL DEFAULT '',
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

-- A pair may carry at most one edge of each kind. Two REPLACED_BY edges out of the same
-- node would make the energy redirect ambiguous.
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

/**
 * Why the FTS index is populated by hand rather than by triggers.
 *
 * Triggers would fire on rollback too, and rollback restores `memory_nodes` rows whose FTS
 * entries were never removed. Hand-syncing in one place means there is exactly one code
 * path that can desynchronise the index, and `reindex()` exists to repair it.
 */
export class Store {
  readonly db: Database.Database;
  private readonly path: string;

  constructor(options: StorageOptions) {
    this.path = options.path;

    if (options.path !== ":memory:") {
      const resolved = resolve(options.path);
      const dir = dirname(resolved);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      this.db = new Database(resolved);
    } else {
      this.db = new Database(":memory:");
    }

    if (options.migrate !== false) {
      this.db.exec(SCHEMA);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- nodes

  upsertNode(node: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO memory_nodes
           (id, content, valid_from, invalidated_at, source_authority, alpha,
            validation_count, last_activated_at, is_guardrail, session_id, topic, created_commit)
         VALUES
           (@id, @content, @valid_from, @invalidated_at, @source_authority, @alpha,
            @validation_count, @last_activated_at, @is_guardrail, @session_id, @topic, @created_commit)
         ON CONFLICT(id) DO UPDATE SET
           content = excluded.content,
           valid_from = excluded.valid_from,
           invalidated_at = excluded.invalidated_at,
           source_authority = excluded.source_authority,
           alpha = excluded.alpha,
           validation_count = excluded.validation_count,
           last_activated_at = excluded.last_activated_at,
           is_guardrail = excluded.is_guardrail,
           session_id = excluded.session_id,
           topic = excluded.topic,
           created_commit = excluded.created_commit`
      )
      .run(node);

    this.db.prepare("DELETE FROM memory_fts WHERE id = ?").run(node.id);
    this.db
      .prepare("INSERT INTO memory_fts (id, content) VALUES (?, ?)")
      .run(node.id, node.content);
  }

  invalidateNode(id: string, invalidatedAt: string): void {
    this.db
      .prepare("UPDATE memory_nodes SET invalidated_at = ? WHERE id = ?")
      .run(invalidatedAt, id);
  }

  getNode(id: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM memory_nodes WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
  }

  allNodes(includeInvalidated = true): Record<string, unknown>[] {
    const sql = includeInvalidated
      ? "SELECT * FROM memory_nodes ORDER BY id"
      : "SELECT * FROM memory_nodes WHERE invalidated_at IS NULL ORDER BY id";
    return this.db.prepare(sql).all() as Record<string, unknown>[];
  }

  deleteNode(id: string): void {
    this.db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(id, id);
    this.db.prepare("DELETE FROM memory_nodes WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM memory_fts WHERE id = ?").run(id);
  }

  // ---------------------------------------------------------------- edges

  upsertEdge(edge: {
    from_id: string;
    to_id: string;
    kind: string;
    weight?: number;
  }): number {
    const existing = this.db
      .prepare(
        "SELECT id FROM memory_edges WHERE from_id = ? AND to_id = ? AND kind = ?"
      )
      .get(edge.from_id, edge.to_id, edge.kind) as { id: number } | undefined;

    if (existing) return existing.id;

    const info = this.db
      .prepare(
        "INSERT INTO memory_edges (from_id, to_id, kind, weight) VALUES (?, ?, ?, ?)"
      )
      .run(edge.from_id, edge.to_id, edge.kind, edge.weight ?? 1.0);

    return Number(info.lastInsertRowid);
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
    this.db.prepare("DELETE FROM memory_edges WHERE id = ?").run(id);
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
        "INSERT INTO memory_commits (hash, message, created_at, parent_id) VALUES (?, ?, ?, ?)"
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

  /**
   * Roll back to the state as of `commitId`, INCLUSIVE.
   *
   * Everything committed after `commitId` is undone by replaying its operations in reverse
   * order, newest commit first. Then `commitId`'s own operations are undone, restoring the
   * state that existed just before it. Undone commits are marked so `log` can show that
   * they were reverted rather than deleted.
   */
  rollback(commitId: number): { undone: number; ops: number } {
    const target = this.db
      .prepare("SELECT id FROM memory_commits WHERE id = ?")
      .get(commitId) as { id: number } | undefined;

    if (!target) throw new Error(`no commit with id ${commitId}`);

    const affected = this.db
      .prepare("SELECT id FROM memory_commits WHERE id >= ? ORDER BY id DESC")
      .all(commitId) as { id: number }[];

    let ops = 0;

    const undo = this.db.transaction(() => {
      for (const { id } of affected) {
        const recorded = this.commitOps(id);

        for (let i = recorded.length - 1; i >= 0; i--) {
          const entry = recorded[i];
          ops++;

          if (entry.target_kind === "node") {
            if (entry.op === "insert") {
              // The row did not exist before: remove it.
              this.deleteNode(entry.target_id);
            } else {
              const before = entry.before_json ? JSON.parse(entry.before_json) : null;
              if (before) this.upsertNode(before);
              else this.deleteNode(entry.target_id);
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

      // Mark the undone commits. Kept in the table so the history shows the reversion
      // rather than pretending those commits never happened.
      for (const { id } of affected) {
        this.db
          .prepare("UPDATE memory_commits SET message = message || ' [reverted]' WHERE id = ? AND message NOT LIKE '%[reverted]%'")
          .run(id);
      }
    });

    undo();

    return { undone: affected.length, ops };
  }

  /**
   * Read cached embeddings for a set of content hashes.
   *
   * Returns a Map keyed by hash. Missing entries are simply absent -- the caller embeds the
   * difference and writes it back. Deliberately not "return nulls in order": the caller has
   * to do the set arithmetic anyway to know which texts to send to the model.
   */
  loadEmbeddings(keys: string[]): Map<string, Buffer> {
    const found = new Map<string, Buffer>();
    if (keys.length === 0) return found;

    // Chunked so a 6,500-row corpus does not exceed SQLite's bound-parameter limit (999 by
    // default in older builds).
    const chunk = 500;
    const statement = this.db.prepare(
      "SELECT key, vector FROM memory_embeddings WHERE key = ?"
    );

    for (let start = 0; start < keys.length; start += chunk) {
      for (const key of keys.slice(start, start + chunk)) {
        const row = statement.get(key) as { key: string; vector: Buffer } | undefined;
        if (row) found.set(row.key, Buffer.from(row.vector));
      }
    }

    return found;
  }

  /** Persist embeddings. Replaces an existing row for the same key. */
  saveEmbeddings(
    entries: { key: string; model: string; dimensions: number; vector: Buffer }[]
  ): number {
    if (entries.length === 0) return 0;

    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO memory_embeddings (key, model, dimensions, vector, created_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();

    const write = this.db.transaction(() => {
      for (const entry of entries) {
        insert.run(entry.key, entry.model, entry.dimensions, entry.vector, now);
      }
    });
    write();

    return entries.length;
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
    const nodes = this.allNodes();
    const rebuild = this.db.transaction(() => {
      this.db.exec("DELETE FROM memory_fts");
      const insert = this.db.prepare(
        "INSERT INTO memory_fts (id, content) VALUES (?, ?)"
      );
      for (const node of nodes) {
        insert.run(node.id as string, node.content as string);
      }
    });
    rebuild();
    return nodes.length;
  }

  /** Full-text search returning node ids ordered by BM25. Used by the lexical baselines. */
  ftsSearch(query: string, limit = 50): { id: string; bm25: number }[] {
    const tokens = String(query ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 1);

    if (tokens.length === 0) return [];

    // Quote each token so FTS5 treats it as a literal rather than an operator.
    const match = tokens.map((token) => `"${token}"`).join(" OR ");

    try {
      const rows = this.db
        .prepare(
          `SELECT id, bm25(memory_fts) AS score FROM memory_fts
           WHERE memory_fts MATCH ? ORDER BY score LIMIT ?`
        )
        .all(match, limit) as { id: string; score: number }[];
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
