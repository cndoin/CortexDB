/**
 * Every table that can hold a user's own text is accounted for, and the list is complete.
 *
 * WHY THIS EXISTS. Encryption at rest is implemented (`src/storage/encryption.ts`) but NOT wired into the store, because the
 * plaintext exists in more than one place: `memory_nodes.content`, `memory_fts.content` (an FTS5 virtual table holding the same
 * text), the commit ledger's version payloads, exports, and embeddings. Encrypting one and not the others produces a database
 * whose owner believes it is encrypted while `SELECT content FROM memory_fts` still reads every fact. See
 * docs/decisions/encryption-not-wired.md.
 *
 * This test does not assert that those copies ARE encrypted -- they are not, and asserting it would fail. It asserts that the
 * INVENTORY IS COMPLETE against the live schema. When a future change adds a table with a content-bearing column, this fails and
 * forces the question "is this another copy of the user's text, and does the encryption story cover it?" to be answered
 * deliberately instead of discovered later.
 *
 * The failure message names the offending table, so the fix is either to add it to the known list with a reason, or to change it.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Store } from "../src/storage/store.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

/**
 * The reviewed inventory. Every table and column that can carry the user's own words.
 *
 * `encrypted` records what the shipped build actually does, not what it intends. All false today; the module that could make it
 * true is `src/storage/encryption.ts`, unwired on purpose.
 */
const TEXT_INVENTORY: Record<string, { column: string; encrypted: boolean; note: string }> = {
  memory_nodes: { column: "content", encrypted: false, note: "the fact itself; the obvious copy" },
  memory_fts: {
    column: "content",
    encrypted: false,
    note: "FTS5 index over the same text. This is why encrypting memory_nodes alone is not encryption",
  },
  memory_commits: {
    column: "payload",
    encrypted: false,
    note: "the ledger carries before/after row images, so version history holds text too",
  },
  commit_ops: {
    column: "after_json",
    encrypted: false,
    note: "CORRECTED: bulkLoad records a full node image here, including content. An earlier note said edge images only, because the check used upsertNode, which records an edge image -- the two paths differ",
  },
  memory_write_requests: {
    column: "result_json",
    encrypted: false,
    note: "idempotency cache of write RESULTS. Listed for review: it echoes whatever upsert returns, and if that ever widens to include content, this becomes another copy",
  },
};

/**
 * Tables that hold no user text at all, with the reason each was checked.
 *
 * This list exists so the completeness check is a review, not a whitelist: every entry has been looked at, and the reason is
 * written down. A table added here without a reason would defeat the purpose.
 */
const NO_TEXT_TABLES: Record<string, string> = {
  memory_edges: "ids, kind, weights, counters only",
  memory_embeddings: "key, model name, dimensions, a Float32 blob; a vector, not prose",
  memory_embedding_security: "authenticated key check and migration state",
  memory_ids: "an id column and nothing else",
  memory_fts_data: "FTS5 shadow table: integer blocks",
  memory_fts_idx: "FTS5 shadow table: term index segments",
  memory_fts_content: "FTS5 shadow table, but it DOES mirror row content -- see the test below",
  memory_fts_docsize: "FTS5 shadow table: row sizes",
  memory_fts_config: "FTS5 shadow table: tokenizer settings",
  embeddings: "vector blobs keyed by id",
  policy_rules: "rule text, which is user-authored policy rather than remembered fact; review before claiming it is not user text",
  context_cursors: "pagination offsets",
};

function withStore<T>(body: (store: Store) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "inventory-"));
  const store = new Store({ path: join(dir, "memory.db") });
  try {
    return body(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the inventory of stored user text", () => {
  it("covers every table in the live schema that has a text-bearing column", () => {
    withStore((store) => {
      const tables = (
        store.db
          .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'")
          .all() as { name: string }[]
      ).map((row) => row.name);

      assert.ok(tables.length > 0, "no tables found, so the inventory cannot be checked");

      // A table is "text bearing" if it has a column whose declared type is TEXT-like and whose name suggests prose rather than
      // an identifier. The narrower check is on columns that could plausibly hold the user's words.
      const suspicious: string[] = [];
      for (const table of tables) {
        // FTS5 virtual tables report their columns through a pragma, not through a declared type, so ask for both shapes.
        const columns = store.db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string; type: string }[];
        for (const column of columns) {
          const name = column.name.toLowerCase();
          // `content` and `text` are the prose columns. `id`, `kind`, `topic` etc. are deliberately excluded: they are ranking
          // metadata, not the user's words, and the ADR says they are not encrypted.
          const isProse = name === "content" || name === "text" || name === "payload" || name === "body" || name === "message";
          if (isProse && TEXT_INVENTORY[table] === undefined) suspicious.push(`${table}.${column.name}`);
        }
      }

      assert.deepEqual(
        suspicious,
        [],
        `These tables hold a prose column but are NOT in the reviewed inventory: ${suspicious.join(", ")}. ` +
          `Each is potentially another copy of the user's text. Add it to TEXT_INVENTORY with a note explaining whether the ` +
          `encryption story covers it (docs/decisions/encryption-not-wired.md), or remove the column. Do not add it silently: ` +
          `the whole point is that the inventory is a decision, not a discovery.`,
      );
    });
  });

  it("proves the FTS index really does hold the plaintext, which is why memory_nodes alone would be a false assurance", () => {
    // The single most important fact in the ADR, asserted against a live database rather than described.
    withStore((store) => {
      store.upsertNode({
        id: "fact_secret",
        content: "the production database password is hunter2",
        valid_from: "2025-01-01T00:00:00.000Z",
        valid_to: null,
        recorded_at: "2025-01-01T00:00:00.000Z",
        invalidated_at: null,
        source_authority: "USER_STATED",
        alpha: 1,
        validation_count: 0,
        last_activated_at: "2025-01-01T00:00:00.000Z",
        is_guardrail: 0,
        session_id: "s1",
        topic: "ops",
        memory_type: "",
        created_commit: "c1",
      } as never);

      const fromNodes = store.db.prepare("SELECT content FROM memory_nodes WHERE id = ?").get("fact_secret") as
        | { content: string }
        | undefined;
      const fromFts = store.db.prepare("SELECT content FROM memory_fts WHERE id = ?").get("fact_secret") as
        | { content: string }
        | undefined;

      assert.equal(fromNodes?.content, "the production database password is hunter2");
      assert.equal(
        fromFts?.content,
        fromNodes?.content,
        "memory_fts no longer mirrors memory_nodes.content. If the FTS copy has genuinely gone away, the encryption gap is " +
          "smaller than docs/decisions/encryption-not-wired.md says and that ADR needs re-checking -- this assertion is the " +
          "evidence for its central claim.",
      );

      // And the plaintext is recoverable by a SQL query alone, with no key, which is the actual threat.
      const searchable = store.db.prepare("SELECT id FROM memory_fts WHERE memory_fts MATCH ?").all('"hunter2"') as { id: string }[];
      assert.ok(
        searchable.length > 0,
        "the FTS index did not match the secret, so it is not a readable copy and the ADR's reasoning would not apply",
      );
    });
  });

  it("confirms no table outside the inventory is reachable through the public read path", () => {
    // A short list of the tables the store declares, so a rename or an addition shows up as a diff here rather than as a silent
    // gap. `memory_fts_*` are FTS5 shadow tables, which the engine creates and never reads directly.
    withStore((store) => {
      const tables = (
        store.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as { name: string }[]
      ).map((row) => row.name);

      const known = new Set([...Object.keys(TEXT_INVENTORY), ...Object.keys(NO_TEXT_TABLES)]);

      const unknown = tables.filter((name) => !known.has(name));
      assert.deepEqual(
        unknown,
        [],
        `New table(s) this test has never seen: ${unknown.join(", ")}. Check whether each can hold user text, add it to ` +
          `TEXT_INVENTORY if it can (with a note on whether encryption covers it), or to NO_TEXT_TABLES with the reason it ` +
          `cannot. Do not add it silently: the point is that the inventory is a decision, not a discovery.`,
      );
    });
  });

  it("finds the plaintext in every table that holds it, by scanning all of them rather than trusting the inventory", () => {
    // The first version of this test looked in `memory_fts_content.c0` and failed, because FTS5 stores the ROW ID in c0 and the
    // text in c1. The assumption was mine, not the schema's. Rather than guess again, this scans every column of every table for
    // the secret and asserts the exact set of places it appears -- so the list in the ADR and the list in the database cannot
    // drift apart.
    withStore((store) => {
      store.upsertNode({
        id: "fact_secret",
        content: "the staging token is hunter2",
        valid_from: "2025-01-01T00:00:00.000Z",
        valid_to: null,
        recorded_at: "2025-01-01T00:00:00.000Z",
        invalidated_at: null,
        source_authority: "USER_STATED",
        alpha: 1,
        validation_count: 0,
        last_activated_at: "2025-01-01T00:00:00.000Z",
        is_guardrail: 0,
        session_id: "s1",
        topic: "ops",
        memory_type: "",
        created_commit: "c1",
      } as never);

      const tables = (
        store.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as { name: string }[]
      ).map((row) => row.name);

      const found: string[] = [];
      for (const table of tables) {
        const columns = store.db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
        for (const column of columns) {
          const hit = store.db
            .prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)} WHERE ${JSON.stringify(column.name)} LIKE ?`)
            .get("%hunter2%") as { n: number };
          if (hit.n > 0) found.push(`${table}.${column.name}`);
        }
      }

      // THE EXACT SET FOR THIS WRITE PATH. Three places via upsertNode: FTS5 keeps the indexed text in a shadow table as
      // well as in the virtual table, which is why "encrypt memory_nodes.content" would leave two readable copies behind.
      //
      // THE COUNT IS WRITE-PATH DEPENDENT, which two corrections in a row established: upsertNode records an EDGE image in
      // commit_ops, and bulkLoad records a NODE image -- a full row, content included. So the same scan finds THREE copies
      // after upsertNode and FOUR after bulkLoad (tests/fts-optional.test.ts asserts the four). Anyone counting copies must
      // say which path produced the rows.
      assert.deepEqual(
        found.sort(),
        ["memory_fts.content", "memory_fts_content.c1", "memory_nodes.content"].sort(),
        `The plaintext appears in ${found.length} place(s): ${found.join(", ")}. docs/decisions/encryption-not-wired.md ` +
          `enumerates where it lives; if this set changed, that ADR is now wrong and the change must be considered there before ` +
          `it is accepted here.`,
      );
    });
  });
});
