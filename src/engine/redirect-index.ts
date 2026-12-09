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

  constructor(private readonly store: Store) {
    store.db.exec(SCHEMA);
  }

  /** Bumped on every structural change; callers can use it as a change notification. */
  get generation(): number {
    return this.cacheGeneration;
  }

  private load(): void {
    if (this.loaded) return;
    const rows = this.store.db
      .prepare("SELECT from_id, to_id, effective_at, recorded_at FROM memory_redirects")
      .all() as RedirectEntry[];
    for (const row of rows) {
      const list = this.successors.get(row.from_id) ?? [];
      list.push(row);
      this.successors.set(row.from_id, list);
    }
    this.loaded = true;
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
    this.load();
    if (from === to) return [from, to];

    // Follow successors from `to`; if we reach `from`, the new edge closes the loop.
    const path = [to];
    const seen = new Set([to]);
    let current = to;
    for (let guard = 0; guard < 100_000; guard++) {
      const next = this.pickSuccessor(current, null);
      if (next === null) return null;
      path.push(next);
      if (next === from) return [from, ...path];
      if (seen.has(next)) return null; // an existing cycle elsewhere; not this write's fault
      seen.add(next);
      current = next;
    }
    return null;
  }

  /**
   * Record a replacement. Idempotent on (from, to): re-recording the same link does not
   * duplicate it, which matters because bulk importers replay.
   */
  add(entry: RedirectEntry): { created: boolean; cycle: string[] | null } {
    this.load();
    const cycle = this.findCycle(entry.from_id, entry.to_id);
    if (cycle) return { created: false, cycle };

    const existing = this.successors.get(entry.from_id) ?? [];
    if (existing.some((candidate) => candidate.to_id === entry.to_id)) {
      return { created: false, cycle: null };
    }

    this.store.db
      .prepare(
        `INSERT INTO memory_redirects (from_id, to_id, effective_at, recorded_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(from_id) DO UPDATE SET
           to_id = excluded.to_id,
           effective_at = excluded.effective_at,
           recorded_at = excluded.recorded_at
         WHERE excluded.effective_at >= memory_redirects.effective_at`,
      )
      .run(entry.from_id, entry.to_id, entry.effective_at, entry.recorded_at);

    // Keep the newest successor first for the common case, but resolve always re-sorts by
    // effective time so insertion order cannot influence an answer.
    const list = existing.filter((candidate) => candidate.to_id !== entry.to_id);
    list.push(entry);
    list.sort((a, b) => (a.effective_at < b.effective_at ? 1 : a.effective_at > b.effective_at ? -1 : 0));
    this.successors.set(entry.from_id, list);
    this.invalidate();
    return { created: true, cycle: null };
  }

  remove(fromId: string): boolean {
    this.load();
    const result = this.store.db
      .prepare("DELETE FROM memory_redirects WHERE from_id = ?")
      .run(fromId);
    this.successors.delete(fromId);
    this.invalidate();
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
    const edges = this.store.db
      .prepare(
        `SELECT e.from_id, e.to_id, t.valid_from, t.recorded_at
           FROM memory_edges e JOIN memory_nodes t ON t.id = e.to_id
          WHERE e.kind = 'REPLACED_BY'`,
      )
      .all() as { from_id: string; to_id: string; valid_from: string; recorded_at: string }[];

    this.store.db.transaction(() => {
      this.store.db.exec("DELETE FROM memory_redirects");
    }).immediate();

    this.successors.clear();
    this.invalidate();

    const cycles: string[][] = [];
    let entries = 0;
    let skipped = 0;

    for (const edge of edges) {
      if (edge.from_id === edge.to_id) {
        cycles.push([edge.from_id, edge.to_id]);
        skipped++;
        continue;
      }
      // Sequential insertion with the same cycle guard the write path uses: a rebuild must not
      // import a cycle that the write path would have refused.
      const cycle = this.findCycle(edge.from_id, edge.to_id);
      if (cycle) {
        cycles.push(cycle);
        skipped++;
        continue;
      }
      const result = this.add({
        from_id: edge.from_id,
        to_id: edge.to_id,
        effective_at: edge.valid_from,
        recorded_at: edge.recorded_at || edge.valid_from,
      });
      if (result.created) entries++;
      else skipped++;
    }

    return { entries, cycles, skipped };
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

    for (const [from, list] of this.successors) {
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

      const path = this.resolve(from, null);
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
