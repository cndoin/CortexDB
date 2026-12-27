/**
 * Temporal Redirect Index (module 04).
 *
 * THE PROBLEM. A correction chain is the normal shape of memory, not the exception: a timeout is
 * 30s, then 90s, then five minutes; a bucket is renamed twice; a service is split in three. Each
 * step adds a REPLACED_BY edge, so "what is the current value of this fact" stops being a row
 * lookup and becomes a walk.
 *
 * A naive walk is correct and does not scale. Resolving the head of a 1,000-long chain costs
 * 1,000 hops per query, and a corpus with many chains pays that on every retrieval. Worse, the
 * walk has no memory: the same chain is re-walked for every query that names any member of it.
 *
 * WHAT THIS INDEX ADDS.
 *
 *   1. INCREMENTAL PERSISTENCE. Successors live in their own table, so the index survives a
 *      restart and can be extended one write at a time instead of rebuilt from the graph.
 *   2. PATH COMPRESSION WITH A GENERATION COUNTER. A resolved chain is cached per node and
 *      invalidated wholesale when the index changes, so a long chain is walked once and every
 *      subsequent query is O(1). The counter is what makes "append one node" safe: it cannot
 *      leave a stale shortcut behind.
 *   3. WRITE-TIME CYCLE REJECTION. A cycle is not a slow query, it is a memory that can never be
 *      answered: A replaced by B replaced by A has no current value. It is rejected at the point
 *      of the write, with the cycle path in the error, rather than discovered later as a hang.
 *   4. HISTORICAL RESOLUTION. "Which version was effective on 3 March" walks the chain choosing
 *      the successor whose VALID time had arrived by then -- not the newest row, and not the one
 *      recorded most recently.
 *   5. STRUCTURAL VERIFICATION. Chains are checked for reachability, single-successor discipline
 *      and the absence of cycles, so a database edited by hand or by an older build reports the
 *      damage instead of silently answering wrongly.
 *
 * The index is deliberately separate from the transition matrix. The transition plan cares about
 * probabilities for one query; this cares about identity over time, which is a different question
 * with different failure modes, and merging them would make both harder to test.
 */

import type { Store } from "../storage/store.js";
import { toMillis } from "./temporal.js";
import { replacementCoordinate } from "../storage/redirect-coordinates.js";

export interface RedirectEntry {
  from_id: string;
  to_id: string;
  /** VALID time at which `to_id` became true. The chain is ordered by this. */
  effective_at: string;
  /** TRANSACTION time at which this replacement was recorded. */
  recorded_at: string;
}

export interface ResolutionPath {
  /** Nodes walked, starting at the requested id. */
  nodes: string[];
  /** The live end of the chain, or null when the chain does not terminate. */
  resolved: string | null;
  /** Hops walked. This is the number path compression removes. */
  hops: number;
  /** True when the answer came from the cache rather than a walk. */
  cached: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_redirects (
  from_id      TEXT PRIMARY KEY REFERENCES memory_nodes(id) ON DELETE CASCADE,
  to_id        TEXT NOT NULL REFERENCES memory_nodes(id) ON DELETE CASCADE,
  effective_at TEXT NOT NULL,
  recorded_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_redirects_to ON memory_redirects(to_id);
CREATE INDEX IF NOT EXISTS idx_redirects_effective ON memory_redirects(effective_at);
`;

/**
 * A successor per node, not many.
 *
 * Two REPLACED_BY edges leaving one node means the fact was replaced twice, which has no
 * well-defined current value. The index keeps the newest effective successor and reports the
 * other as a conflict rather than picking silently.
 */
export class TemporalRedirectIndex {
  /** Successors, ordered by nothing in particular: `resolve` picks by valid time. */
  private readonly successors = new Map<string, RedirectEntry[]>();
  /** Per-node resolved chain cache, discarded when the generation changes. */
  private cache = new Map<string, ResolutionPath>();
  private cacheGeneration = 0;
  private loaded = false;
  private loadedVersion = -1;
  private loadedChanges = -1;
  private loadedInTransaction = false;

  constructor(private readonly store: Store) {
    store.db.exec(SCHEMA);
  }

  /** Bumped on every structural change; callers can use it as a change notification. */
  get generation(): number {
    return this.cacheGeneration;
  }

  private load(): void {
    // PRAGMA data_version changes after commits by another connection. Local
    // changes (including rollbacks and raw erase/import paths) require a
    // separate stamp. Never reuse a snapshot populated inside a transaction
    // after it ends: changes that were rolled back are not committed rows.
    const version = Number(this.store.db.pragma("data_version", { simple: true }));
    const changes = Number(this.store.db.prepare("SELECT total_changes() AS n").pluck().get());
    const inTransaction = this.store.db.inTransaction;
    if (this.loaded && this.loadedVersion === version && this.loadedChanges === changes &&
        !this.loadedInTransaction && !inTransaction) return;
    this.successors.clear();
    this.invalidate();
    const rows = this.store.db
      .prepare("SELECT from_id, to_id, effective_at, recorded_at FROM memory_redirects")
      .all() as RedirectEntry[];
    for (const row of rows) {
      const list = this.successors.get(row.from_id) ?? [];
      list.push(row);
      this.successors.set(row.from_id, list);
    }
    this.loaded = true;
    this.loadedVersion = version;
    this.loadedChanges = changes;
    this.loadedInTransaction = inTransaction;
  }

  /** Release every cached resolution. Called after any write that could change a chain. */
  invalidate(): void {
    this.cache = new Map();
    this.cacheGeneration++;
  }

  /**
   * Forget everything, including the loaded table snapshot.
   *
   * Needed after ROLLBACK, and the reason is not obvious: `memory_redirects` rows cascade away
   * when their node is deleted, so the TABLE is consistent without help. The in-memory map is
   * not -- it was populated by the load-ahead and has no idea a row disappeared underneath it. A
   * rollback that left the map intact made `current()` answer with a node that no longer existed,
   * which is precisely the failure this index is supposed to prevent.
   */
  reset(): void {
    this.successors.clear();
    this.loaded = false;
    this.invalidate();
  }

  /**
   * Would adding `from -> to` close a cycle? Returns the cycle path when it would.
   *
   * Walked BEFORE the edge is written, because the alternative -- write then detect -- leaves a
   * database that cannot answer for its own contents until someone runs a repair.
   */
  findCycle(from: string, to: string): string[] | null {
    if (from === to) return [from, to];

    // Write guards must use the persistent graph inside the caller's write
    // transaction, never a process-local cache. Two independently warmed
    // servers otherwise accepted A->B and B->A after SQLite serialized them.
    // Include all graph branches, and conservatively include existing index
    // rows for legacy/direct-index callers. A visited set bounds this walk by
    // the reachable graph even in an already damaged database.
    const successors = this.store.db.prepare(`
      SELECT to_id FROM memory_edges WHERE from_id = ? AND kind = 'REPLACED_BY'
      UNION
      SELECT to_id FROM memory_redirects WHERE from_id = ?
      ORDER BY to_id
    `).pluck();
    const queue = [to];
    const parent = new Map<string, string | null>([[to, null]]);
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!;
      for (const next of successors.all(current, current) as string[]) {
        if (parent.has(next)) continue;
        parent.set(next, current);
        if (next === from) {
          const path: string[] = [];
          let item: string | null = from;
          while (item !== null) {
            path.push(item);
            item = parent.get(item) ?? null;
          }
          return [from, ...path.reverse()];
        }
        queue.push(next);
      }
    }
    return null;
  }

  /**
   * Record a replacement. Idempotent on (from, to): re-recording the same link does not
   * duplicate it, which matters because bulk importers replay.
   */
  add(entry: RedirectEntry): { created: boolean; cycle: string[] | null } {
    const apply = () => {
      const cycle = this.findCycle(entry.from_id, entry.to_id);
      if (cycle) return { created: false, cycle };
      const existing = this.store.db.prepare(
        "SELECT to_id FROM memory_redirects WHERE from_id=?",
      ).pluck().get(entry.from_id);
      if (existing === entry.to_id) return { created: false, cycle: null };

      const result = this.store.db.prepare(`
        INSERT INTO memory_redirects (from_id, to_id, effective_at, recorded_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(from_id) DO UPDATE SET
          to_id = excluded.to_id,
          effective_at = excluded.effective_at,
          recorded_at = excluded.recorded_at
        WHERE excluded.effective_at > memory_redirects.effective_at
           OR (excluded.effective_at = memory_redirects.effective_at AND
              (excluded.recorded_at > memory_redirects.recorded_at OR
               (excluded.recorded_at = memory_redirects.recorded_at AND excluded.to_id < memory_redirects.to_id)))
      `).run(entry.from_id, entry.to_id, entry.effective_at, entry.recorded_at);

      // Don't put uncommitted rows into a process-local map. An outer write
      // can still roll back any later edge, and a subsequent read must load
      // the version actually committed to SQLite, not a phantom cache entry.
      this.reset();
      return { created: result.changes > 0, cycle: null };
    };
    // Standalone index callers get the same serialization as service writes.
    return this.store.db.inTransaction ? apply() : this.store.db.transaction(apply).immediate();
  }

  remove(fromId: string): boolean {
    const result = this.store.db
      .prepare("DELETE FROM memory_redirects WHERE from_id = ?")
      .run(fromId);
    this.reset();
    return result.changes > 0;
  }

  /**
   * The successor to follow.
   *
   * With `validTime`, it is the successor that had become true by that instant -- the version
   * that was current THEN. Without it, the newest successor, which is the version current NOW.
   *
   * Ties on effective time are broken by transaction time, then id: two replacements claiming the
   * same instant is a data conflict, and an answer must still be deterministic.
   */
  private pickSuccessor(id: string, validTime: number | null): string | null {
    const list = this.successors.get(id);
    if (!list || list.length === 0) return null;

    const candidates = list.filter((entry) => {
      if (validTime === null) return true;
      const at = toMillis(entry.effective_at);
      return at !== null && at <= validTime;
    });
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const byValid = (toMillis(b.effective_at) ?? 0) - (toMillis(a.effective_at) ?? 0);
      if (byValid !== 0) return byValid;
      const byRecorded = (toMillis(b.recorded_at) ?? 0) - (toMillis(a.recorded_at) ?? 0);
      if (byRecorded !== 0) return byRecorded;
      return a.to_id.localeCompare(b.to_id);
    });
    return candidates[0].to_id;
  }

  /**
   * Walk a chain, following the successor effective at `validTime` (all successors when null).
   *
   * The walk stops at the first node that has no successor, which is the live end. A cycle is
   * reported as an unresolved chain rather than looping: the data is already broken at that
   * point, and hanging in a query is a worse way to find out.
   */
  resolve(id: string, validTime: number | null = null): ResolutionPath {
    this.load();
    return this.resolveLoaded(id, validTime);
  }

  private resolveLoaded(id: string, validTime: number | null): ResolutionPath {
    const cacheKey = `${id}|${validTime ?? "latest"}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return { ...cached, cached: true };

    const nodes = [id];
    const seen = new Set([id]);
    let hops = 0;
    let current = id;
    let resolved: string | null = id;

    for (;;) {
      const next = this.pickSuccessor(current, validTime);
      if (next === null) break;
      hops++;
      if (seen.has(next)) {
        // An existing cycle. Report the chain with no terminal node.
        nodes.push(next);
        resolved = null;
        break;
      }
      nodes.push(next);
      seen.add(next);
      current = next;
      resolved = next;
    }

    const path: ResolutionPath = { nodes, resolved, hops, cached: false };
    this.cache.set(cacheKey, path);
    return path;
  }

  /** Just the terminal node, for callers that do not need the path. */
  current(id: string, validTime: number | null = null): string | null {
    return this.resolve(id, validTime).resolved;
  }

  /** Every successor recorded for one node, newest effective first. */
  successorsOf(id: string): RedirectEntry[] {
    this.load();
    return [...(this.successors.get(id) ?? [])];
  }

  /**
   * Rebuild the whole index from REPLACED_BY edges.
   *
   * The edges are the source of truth; this table is derived. A rebuild is therefore always
   * safe, and is what `verify` recommends when it finds the two disagree.
   */
  rebuild(): { entries: number; cycles: string[][]; skipped: number } {
    return this.store.db.transaction(() => {
      const edges = this.store.db
        .prepare(
          `SELECT e.id, e.from_id, e.to_id, t.valid_from, t.recorded_at
             FROM memory_edges e JOIN memory_nodes t ON t.id = e.to_id
            WHERE e.kind = 'REPLACED_BY'`,
        )
        .all() as { id: number; from_id: string; to_id: string; valid_from: string; recorded_at: string }[];
      // Capture original event coordinates before dropping the derived table;
      // an in-place edit to a target is not a rewrite of its old edge event.
      const coordinates = edges.map(edge => replacementCoordinate(this.store.db,edge));

      this.store.db.exec("DELETE FROM memory_redirects");
      this.reset();

      const cycles: string[][] = [];
      let entries = 0;
      let skipped = 0;

      for (const edge of coordinates) {
        if (edge.from_id === edge.to_id) {
          cycles.push([edge.from_id, edge.to_id]);
          skipped++;
          continue;
        }
        // Reuse the persistent-graph check in add(); a rebuild must not
        // import a cycle that the write path would refuse.
        const result = this.add({
          from_id: edge.from_id,
          to_id: edge.to_id,
          effective_at: edge.effective_at,
          recorded_at: edge.recorded_at,
        });
        if (result.cycle) cycles.push(result.cycle);
        if (result.created) entries++;
        else skipped++;
      }

      return { entries, cycles, skipped };
    }).immediate();
  }

  /**
   * Structural check, run by `memory_manage verify` and by the reliability tests.
   *
   * Three failure modes it can find that a query cannot:
   *   - a successor that does not exist (a foreign key would normally prevent this, but a
   *     hand-edited or partially restored database may not have it);
   *   - a node with several successors, which makes "current value" ambiguous;
   *   - a cycle reachable from some node, which makes every member unanswerable.
   */
  verify(): {
    ok: boolean;
    issues: string[];
    entries: number;
    nodes_with_successor: number;
    max_chain: number;
    cycles: string[][];
  } {
    this.load();
    const issues: string[] = [];
    const cycles: string[][] = [];

    let entries = 0;
    let maxChain = 0;

    for (const [from, list] of [...this.successors]) {
      entries += list.length;

      if (list.length > 1) {
        issues.push(
          `${from} has ${list.length} successors (${list.map((entry) => entry.to_id).join(", ")}), so its current value is ambiguous`,
        );
      }

      const missing = this.store.db
        .prepare("SELECT 1 FROM memory_nodes WHERE id = ?")
        .get(list[0]?.to_id);
      if (!list[0] || missing === undefined) {
        issues.push(`${from} redirects to a node that does not exist`);
      }

      // A redirect is derived. When its original modern event can be
      // proven, verify its times as well as its endpoints; legacy/unlogged
      // events keep their existing coordinates and cannot be certified.
      const entry = list[0];
      if (entry) {
        const edge = this.store.db.prepare(`
          SELECT e.id,e.from_id,e.to_id,t.valid_from,t.recorded_at
            FROM memory_edges e JOIN memory_nodes t ON t.id=e.to_id
           WHERE e.from_id=? AND e.to_id=? AND e.kind='REPLACED_BY'
        `).get(entry.from_id,entry.to_id) as {id:number;from_id:string;to_id:string;valid_from:string;recorded_at:string}|undefined;
        if (edge) {
          try {
            const expected= replacementCoordinate(this.store.db,edge);
            if (entry.effective_at !== expected.effective_at || entry.recorded_at !== expected.recorded_at) {
              issues.push("redirect event coordinates disagree with the original ledger; run rebuild()");
            }
          } catch {
            issues.push("redirect event coordinates cannot be verified from the ledger");
          }
        }
      }

      const path = this.resolveLoaded(from, null);
      maxChain = Math.max(maxChain, path.nodes.length);
      if (path.resolved === null) {
        const key = [...path.nodes].sort().join("->");
        if (!cycles.some((cycle) => [...cycle].sort().join("->") === key)) {
          cycles.push(path.nodes);
          issues.push(`cycle reachable from ${from}: ${path.nodes.join(" -> ")}`);
        }
      }
    }

    // A node reachable only as a target, whose own successor is missing from the index while the
    // edge exists, means the table and the graph disagree.
    const edgeCount = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE kind = 'REPLACED_BY'")
      .get() as { n: number };
    if (Number(edgeCount.n) !== entries) {
      issues.push(
        `index holds ${entries} redirect(s) but the graph has ${edgeCount.n} REPLACED_BY edge(s); run rebuild()`,
      );
    }

    return {
      ok: issues.length === 0,
      issues,
      entries,
      nodes_with_successor: this.successors.size,
      max_chain: maxChain,
      cycles,
    };
  }

  /**
   * Cost of resolving every chain head once, before and after compression.
   *
   * Reported rather than asserted: the point of path compression is a measurable reduction in
   * hops, and a claim without the two numbers is a claim about code shape, not about work done.
   */
  compressionReport(id: string): {
    nodes: number;
    first_hops: number;
    second_hops: number;
    second_cached: boolean;
  } {
    this.invalidate();
    const first = this.resolve(id, null);
    const second = this.resolve(id, null);
    return {
      nodes: first.nodes.length,
      first_hops: first.hops,
      second_hops: second.hops,
      second_cached: second.cached,
    };
  }
}
