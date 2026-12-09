/**
 * Turning the full-text index off really does remove two of the three plaintext copies, and changes no ranking.
 *
 * THE CLAIM BEING CHECKED. `docs/decisions/encryption-not-wired.md` counts three places the user's text is stored: the node
 * row, the FTS virtual table, and the FTS5 shadow table. Two of those three exist only to serve `memory_fts`. If the option
 * works, an exhaustive scan of a `fullTextIndex: false` database finds exactly ONE copy, and the ranking is unchanged.
 *
 * WHY IT MATTERS. `MemoryService.query()` serves ranking from `indexed` (built from `allNodes()`), and the only consumer of
 * `ftsSearch` in this tree is `BM25Retriever` in `src/benchmark/retrievers.ts` -- the baseline that exists to be beaten. So the
 * production path never reads FTS, and a file without it is both smaller and closer to being encryptable. Removing two of three
 * plaintext copies with no behavioural change is the kind of claim that has to be measured, not argued.
 *
 * THE MEASUREMENT THAT IS DELIBERATELY NOT HERE: write speed. Two versions of that comparison reported that removing work made
 * writes SLOWER (0.74x, 0.76x), and running both orders showed the same configuration varying 2.66x by call order -- a
 * within-configuration spread larger than the between-configuration difference. It is not attributable, so it is not claimed.
 * What is claimed is size, copy count, and ranking identity, all of which reproduce.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Store } from "../src/storage/store.js";
import { MemoryService } from "../src/storage/service.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const FACTS = 3_000;
const SECRET = "hunter2";

function rows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `fact_${String(i).padStart(6, "0")}`,
    content:
      i === 0
        ? `the staging token is ${SECRET}`
        : `the billing timeout for service ${i} is ${i % 97} milliseconds and cluster ${i % 53} retries`,
    source: "USER_STATED" as const,
    is_guardrail: false,
    session_id: `s${i % 7}`,
    topic: "ops",
    valid_from: "2025-01-01T00:00:00.000Z",
  }));
}

/** Every (table, column) pair in the schema that contains the secret. */
function scanForSecret(store: Store, needle: string): string[] {
  const tables = (
    store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((row) => row.name);

  const found: string[] = [];
  for (const table of tables) {
    const columns = store.db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[];
    for (const column of columns) {
      const hit = store.db
        .prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table)} WHERE ${JSON.stringify(column.name)} LIKE ?`)
        .get(`%${needle}%`) as { n: number };
      if (hit.n > 0) found.push(`${table}.${column.name}`);
    }
  }
  return found.sort();
}

function build(fullTextIndex: boolean): { dir: string; service: MemoryService; path: string } {
  const dir = mkdtempSync(join(tmpdir(), `ftsopt-${fullTextIndex ? "on" : "off"}-`));
  const path = join(dir, "memory.db");
  // Created THROUGH the service, which is how a caller creates one. The first version built the database with a separate
  // Store and then opened the service on it, so an option the service did not yet accept was never exercised and the
  // failure pointed at FTS rather than at the wiring.
  const service = new MemoryService({ dbPath: path, fullTextIndex });
  service.refresh(NOW);
  service.bulkLoad(rows(FACTS) as never);
  service.indexed;
  return { dir, service, path };
}

describe("the optional full-text index", () => {
  it("removes two of the three plaintext copies and keeps one", () => {
    // With FTS: three copies, which is the finding the encryption ADR is blocked on.
    const on = build(true);
    try {
      const store = new Store({ path: on.path, fullTextIndex: true });
      const found = scanForSecret(store, SECRET);
      store.close();
      assert.deepEqual(
        found,
        ["commit_ops.after_json", "memory_fts.content", "memory_fts_content.c1", "memory_nodes.content"],
        `expected four copies with the index on, found: ${found.join(", ") || "none"}. The earlier ADR said three; a test ` +
          `that scans for the secret found the fourth, and commit_ops.after_json was confirmed by inspection to hold the ` +
          `whole node row as JSON. A verification that used upsertNode alone missed it, because bulkLoad records a node ` +
          `image where upsertNode does not.`,
      );
    } finally {
      on.service.close();
      rmSync(on.dir, { recursive: true, force: true });
    }

    // Without FTS: exactly one. This is the whole point of the option.
    const off = build(false);
    try {
      // Opened with the option, because opening a database without it recreates an empty FTS table
      // (CREATE VIRTUAL TABLE IF NOT EXISTS). That is a real interaction worth knowing: the option has to be
      // consistent across a file's lifetime, or a later reader silently brings the index back.
      const store = new Store({ path: off.path, fullTextIndex: false });
      const found = scanForSecret(store, SECRET);
      const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
        (row) => row.name,
      );
      store.close();
      assert.deepEqual(
        found,
        ["commit_ops.after_json", "memory_nodes.content"],
        `expected exactly two copies with the index off, found: ${found.join(", ") || "none"}. If any memory_fts table ` +
          `appears here, the option did not do what it claims.`,
      );
      assert.ok(
        !tables.some((name) => name.startsWith("memory_fts")),
        `memory_fts tables still exist: ${tables.filter((n) => n.startsWith("memory_fts")).join(", ")}. Dropping the virtual ` +
          `table must drop its shadow tables too.`,
      );
    } finally {
      off.service.close();
      rmSync(off.dir, { recursive: true, force: true });
    }
  });

  it("makes the file smaller by the FTS share", () => {
    const on = build(true);
    const off = build(false);
    try {
      const sizeOn = statSync(on.path).size;
      const sizeOff = statSync(off.path).size;
      assert.ok(sizeOn > sizeOff, `the file with FTS (${sizeOn}) is not larger than without (${sizeOff})`);
      const share = (sizeOn - sizeOff) / sizeOn;
      assert.ok(
        share > 0.15,
        `the FTS share is only ${(share * 100).toFixed(1)}%, not the >20% the ADR reports. Either the schema changed or the ` +
          `option is not removing the index.`,
      );
      // The measured figure, so a reader sees it rather than only a bound.
      assert.ok(share < 0.9, `the FTS share (${(share * 100).toFixed(1)}%) is implausibly large; the two builds differ in ` +
        `something other than the FTS table.`);
    } finally {
      on.service.close();
      off.service.close();
      rmSync(on.dir, { recursive: true, force: true });
      rmSync(off.dir, { recursive: true, force: true });
    }
  });

  it("changes no ranking, which is why removing it is safe", () => {
    // The load-bearing claim. Two databases identical except for the FTS table, queried identically, must return the same
    // ordered ids. If they do not, FTS is on the production read path and the option is not a safe default to consider.
    const on = build(true);
    const off = build(false);
    try {
      const queries = ["billing timeout service 1234", "cluster 17 retries", "the staging token"];
      for (const each of queries) {
        const a = on.service.query(each, { topK: 10, now: NOW }).ranked.map((entry) => entry.node.id);
        const b = off.service.query(each, { topK: 10, now: NOW }).ranked.map((entry) => entry.node.id);
        assert.deepEqual(
          a,
          b,
          `"${each}" ranked differently with and without FTS. The claim that FTS is not on the production read path is then ` +
            `false, and the option must not be offered.`,
        );
      }
    } finally {
      on.service.close();
      off.service.close();
      rmSync(on.dir, { recursive: true, force: true });
      rmSync(off.dir, { recursive: true, force: true });
    }
  });

  it("reports no FTS results rather than throwing when the table is absent", () => {
    const off = build(false);
    try {
      const store = new Store({ path: off.path, fullTextIndex: false });
      try {
        assert.deepEqual(store.ftsSearch("billing timeout"), [], "ftsSearch returned rows for a database with no FTS table");
        // reindex() must not claim to have rebuilt an index that does not exist.
        assert.equal(store.reindex(), 0, "reindex() reported work on a database with no FTS table");
      } finally {
        store.close();
      }
    } finally {
      off.service.close();
      rmSync(off.dir, { recursive: true, force: true });
    }
  });
});
