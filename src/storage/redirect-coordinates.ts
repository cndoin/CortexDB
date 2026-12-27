/** Derived redirect maintenance. All mutations are called in the same SQLite
 * transaction as their edge/node mutation; do not trust a process-local map. */
import type { Database } from "better-sqlite3";
import { canonicalInstant } from "../engine/temporal.js";

interface EdgeCoordinate {
  id: number;
  from_id: string;
  to_id: string;
  valid_from: string;
  recorded_at: string;
}
export interface ReplacementCoordinate {
  from_id: string;
  to_id: string;
  effective_at: string;
  recorded_at: string;
}

function tableExists(db: Database): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_redirects'").get());
}

/** The index records the target's time coordinates at link creation, not a
 * subsequent in-place update. Prefer a provable modern event over a derived
 * row even when the latter has the same endpoints. Imported or unlogged
 * rows may lack event evidence; do not manufacture it from unrelated history. */
export function replacementCoordinate(db: Database, edge: EdgeCoordinate): ReplacementCoordinate {
  const current = db.prepare(
    "SELECT from_id,to_id,effective_at,recorded_at FROM memory_redirects WHERE from_id=? AND to_id=?",
  ).get(edge.from_id, edge.to_id) as ReplacementCoordinate | undefined;
  const fallback = () => current ?? {from_id:edge.from_id,to_id:edge.to_id,effective_at:edge.valid_from,recorded_at:edge.recorded_at||edge.valid_from};
  const link = db.prepare(`
    SELECT o.commit_id,o.seq,c.rollback_format,c.message,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.id') END AS edge_id,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.from_id') END AS from_id,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.to_id') END AS to_id,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.kind') END AS kind
      FROM commit_ops o JOIN memory_commits c ON c.id=o.commit_id
     WHERE o.target_kind='edge' AND o.target_id=? AND o.op='insert' AND c.reverted=0
     ORDER BY o.commit_id DESC LIMIT 1
  `).get(String(edge.id)) as {commit_id:number;seq:number;rollback_format:number;message:string;edge_id?:unknown;from_id?:unknown;to_id?:unknown;kind?:unknown} | undefined;
  if (!link || link.rollback_format !== 2) return fallback();
  // Only service operations promise the target-clock convention. A direct
  // low-level index caller may explicitly choose different coordinates.
  if (!/^(upsert |edge |link |merge synchronized project$)/.test(link.message)) return fallback();
  if (link.edge_id !== edge.id || link.from_id !== edge.from_id || link.to_id !== edge.to_id || link.kind !== "REPLACED_BY") {
    throw new Error("Missing original redirect edge evidence; restore a verified backup");
  }
  // Select only metadata; do not read historical content into application space.
  const row = db.prepare(`
    SELECT json_valid(o.after_json) AS valid_image,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.id') END AS id,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.valid_from') END AS valid_from,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.recorded_at') END AS recorded_at,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.created_commit') END AS created_commit,
           CASE WHEN json_valid(o.after_json) THEN json_extract(o.after_json,'$.erased') END AS erased,
           c.rollback_format
      FROM commit_ops o JOIN memory_commits c ON c.id=o.commit_id
     WHERE o.target_kind='node' AND o.target_id=? AND
       (o.commit_id<? OR (o.commit_id=? AND o.seq<=?))
       AND o.after_json IS NOT NULL AND c.reverted=0
     ORDER BY o.commit_id DESC,o.seq DESC LIMIT 1
  `).get(edge.to_id,link.commit_id,link.commit_id,link.seq) as {valid_image:number;id?:unknown;valid_from?:unknown;recorded_at?:unknown;created_commit?:unknown;erased?:unknown;rollback_format:number} | undefined;
  if (!row || row.rollback_format !== 2) return fallback();
  if (row.erased === 1) throw new Error("Cannot reconstruct a redirect from erased history");
  if (!row.valid_image || row.id !== edge.to_id || typeof row.valid_from !== "string" ||
      typeof row.recorded_at !== "string" || typeof row.created_commit !== "number") {
    throw new Error("Missing original redirect event coordinates; restore a verified backup");
  }
  // A portability replacement can install a target with created_commit=0 and
  // no ledger event. If it was edited later, its earliest later before-image
  // still proves whether our candidate event belonged to the same lineage.
  // Only use original coordinates when continuity is provable.
  const liveCommit = db.prepare("SELECT created_commit FROM memory_nodes WHERE id=?").pluck().get(edge.to_id);
  if (!row.created_commit || typeof liveCommit !== "number" || !liveCommit) return fallback();
  if (liveCommit !== row.created_commit) {
    const next = db.prepare(`
      SELECT CASE WHEN json_valid(o.before_json) THEN json_extract(o.before_json,'$.created_commit') END AS created_commit,
             CASE WHEN json_valid(o.before_json) THEN json_extract(o.before_json,'$.valid_from') END AS valid_from,
             CASE WHEN json_valid(o.before_json) THEN json_extract(o.before_json,'$.recorded_at') END AS recorded_at
        FROM commit_ops o JOIN memory_commits c ON c.id=o.commit_id
       WHERE o.target_kind='node' AND o.target_id=? AND
         (o.commit_id>? OR (o.commit_id=? AND o.seq>?))
         AND c.reverted=0 AND o.before_json IS NOT NULL
       ORDER BY o.commit_id,o.seq LIMIT 1
    `).get(edge.to_id,link.commit_id,link.commit_id,link.seq) as {created_commit?:unknown;valid_from?:unknown;recorded_at?:unknown}|undefined;
    if (!next || next.created_commit !== row.created_commit ||
        next.valid_from !== row.valid_from || next.recorded_at !== row.recorded_at) return fallback();
  }
  return {from_id:edge.from_id,to_id:edge.to_id,effective_at:canonicalInstant(row.valid_from),recorded_at:canonicalInstant(row.recorded_at)};
}

/** Rechoose an affected predecessor only when its canonical edge was removed.
 * Removing a different historical branch cannot rewrite the surviving
 * redirect's time coordinates. */
export function reconcileRedirectSource(db: Database, fromId: string): void {
  if (!tableExists(db)) return;
  const surviving = db.prepare(`
    SELECT 1 FROM memory_redirects r JOIN memory_edges e
      ON r.from_id=e.from_id AND r.to_id=e.to_id AND e.kind='REPLACED_BY'
     WHERE r.from_id=?
  `).get(fromId);
  if (surviving) return;
  db.prepare("DELETE FROM memory_redirects WHERE from_id=?").run(fromId);
  const candidates = db.prepare(`
    SELECT e.id,e.from_id,e.to_id,t.valid_from,t.recorded_at
      FROM memory_edges e JOIN memory_nodes t ON t.id=e.to_id
     WHERE e.from_id=? AND e.kind='REPLACED_BY'
  `).all(fromId) as EdgeCoordinate[];
  const best = candidates.map(edge => replacementCoordinate(db,edge)).sort((a,b) =>
    Date.parse(b.effective_at)-Date.parse(a.effective_at) ||
    Date.parse(b.recorded_at)-Date.parse(a.recorded_at) ||
    a.to_id.localeCompare(b.to_id),
  )[0];
  if (best) db.prepare(`
    INSERT INTO memory_redirects (from_id,to_id,effective_at,recorded_at)
    VALUES (@from_id,@to_id,@effective_at,@recorded_at)
  `).run(best);
}

export function redirectPredecessors(db: Database, toId: string): string[] {
  return db.prepare(
    "SELECT DISTINCT from_id FROM memory_edges WHERE to_id=? AND kind='REPLACED_BY'",
  ).pluck().all(toId) as string[];
}
