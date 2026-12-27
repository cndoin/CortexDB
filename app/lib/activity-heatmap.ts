/** Read-only heatmap of persisted commit activity, not inferred AI usage.
 * Dates are UTC to avoid ambiguous hours during daylight-saving changes.
 */
import type Database from "better-sqlite3";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export type HeatmapDays = 7 | 30;
export interface ActivityCell { commits: number; operations: number }
export interface ActivityHeatmap {
  asOf: string;
  start: string;
  days: HeatmapDays;
  cells: (ActivityCell | null)[];
  unplaced: number;
}

function windowStart(now: number, days: HeatmapDays): number {
  return Math.floor(now / DAY) * DAY - (days - 1) * DAY;
}

export function readActivityHeatmap(db: Database.Database, days: HeatmapDays, now = Date.now()): ActivityHeatmap {
  if ((days !== 7 && days !== 30) || !Number.isFinite(now)) throw new Error("Invalid activity window");
  const start = windowStart(now, days);
  const asOf = new Date(now).toISOString();
  const startIso = new Date(start).toISOString();
  // The two reads run against a single snapshot. Counts never read memory content,
  // and never apply the recent-commit list's 40-row cap.
  return db.transaction(() => {
    const rows = db.prepare(`
      SELECT strftime('%Y-%m-%dT%H:00:00.000Z', c.created_at) AS hour,
             COUNT(*) AS commits,
             SUM((SELECT COUNT(*) FROM commit_ops o WHERE o.commit_id = c.id)) AS operations
      FROM memory_commits c
      WHERE julianday(c.created_at) >= julianday(?) AND julianday(c.created_at) <= julianday(?)
      GROUP BY hour
    `).all(startIso, asOf) as (ActivityCell & { hour: string })[];
    const counts = new Map(rows.map(({hour, commits, operations}) => [hour, {commits, operations}]));
    const unplaced = db.prepare("SELECT COUNT(*) FROM memory_commits WHERE julianday(created_at) IS NULL").pluck().get() as number;
    const cells = Array.from({length: days * 24}, (_, i) => {
      const at = start + i * HOUR;
      return at > now ? null : counts.get(new Date(at).toISOString()) ?? {commits: 0, operations: 0};
    });
    return {asOf, start: startIso, days, cells, unplaced};
  }).deferred();
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

export function parseActivityHeatmap(value: unknown, days: HeatmapDays): ActivityHeatmap | null {
  if (!value || typeof value !== "object") return null;
  const v = value as ActivityHeatmap;
  if (v.days !== days || typeof v.asOf !== "string" || typeof v.start !== "string" || !count(v.unplaced)) return null;
  const now = Date.parse(v.asOf), start = Date.parse(v.start);
  if (!Number.isFinite(now) || start !== windowStart(now, days) || !Array.isArray(v.cells) || v.cells.length !== days * 24) return null;
  if (!v.cells.every((cell, i) => start + i * HOUR > now ? cell === null :
    cell !== null && typeof cell === "object" && count(cell.commits) && count(cell.operations) &&
    (cell.commits !== 0 || cell.operations === 0))) return null;
  return v;
}

export function activityLevel(value: number): number {
  return value === 0 ? 0 : value === 1 ? 1 : value === 2 ? 2 : value <= 4 ? 3 : value <= 6 ? 4 : value <= 8 ? 5 : value === 9 ? 6 : 7;
}
