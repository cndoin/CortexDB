/** Read-only heatmap of persisted commit activity, not inferred AI usage.
 * Dates are UTC to avoid ambiguous hours during daylight-saving changes.
 */
import type Database from "better-sqlite3";
import { LEDGER_TIMESTAMP_JD } from "./activity-distribution";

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
  // One classified snapshot counts in-window activity and malformed rows in the
  // same aggregation. Never count operations belonging to malformed timestamps.
  return db.transaction(() => {
    const rows = db.prepare(`
      WITH classified AS MATERIALIZED (SELECT id, ${LEDGER_TIMESTAMP_JD} AS jd FROM memory_commits)
      SELECT c.jd IS NULL AS malformed,
             strftime('%Y-%m-%dT%H:00:00.000Z', c.jd) AS hour,
             COUNT(*) AS commits,
             SUM(CASE WHEN c.jd IS NOT NULL THEN (SELECT COUNT(*) FROM commit_ops o WHERE o.commit_id = c.id) ELSE 0 END) AS operations
      FROM classified c
      WHERE c.jd IS NULL OR (c.jd >= julianday(?) AND c.jd <= julianday(?))
      GROUP BY malformed, hour
    `).all(startIso, asOf) as (ActivityCell & { hour: string | null; malformed: number })[];
    const counts = new Map(rows.filter(row => !row.malformed).map(({hour, commits, operations}) => [hour, {commits, operations}]));
    const unplaced = rows.find(row => row.malformed)?.commits ?? 0;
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

/** Optional local peak scale. Fixed thresholds remain available for comparisons. */
export function relativeActivityLevel(value:number, peak:number):number {
  return value <= 0 || peak <= 0 ? 0 : Math.min(7, Math.ceil(7*value/peak));
}

/** Logarithmic peak scale preserves low-volume structure when a few bursts dominate. */
export function logarithmicActivityLevel(value:number, peak:number):number {
  return value <= 0 || peak <= 0 ? 0 : Math.max(1, Math.min(7, Math.ceil(7*Math.log1p(value)/Math.log1p(peak))));
}
export type HeatmapScale = "fixed" | "relative" | "log";
export function heatmapLevel(value:number, peak:number, scale:HeatmapScale):number {
  return scale === "fixed" ? activityLevel(value) : scale === "relative" ? relativeActivityLevel(value,peak) : logarithmicActivityLevel(value,peak);
}
/** Compute actual inclusive integer bands using the same classifier as the grid.
 * Empty levels are null; binary search avoids rounding boundary drift and work
 * proportional to the number of operations in a large ledger. */
export function heatmapBands(peak:number, scale:HeatmapScale):Array<[number,number]|null> {
  if (scale==='fixed') return [[0,0],[1,1],[2,2],[3,4],[5,6],[7,8],[9,9],[10,Infinity]];
  const maximum = Math.max(0,Math.floor(peak));
  const atLeast = (level:number):number=>{
    let low=1, high=maximum+1;
    while(low<high) {
      const middle=low+Math.floor((high-low)/2);
      if(heatmapLevel(middle,maximum,scale)>=level) high=middle;
      else low=middle+1;
    }
    return low;
  };
  return [[0,0],...Array.from({length:7},(_,i):[number,number]|null=>{
    const min=atLeast(i+1), max=i===6?maximum:atLeast(i+2)-1;
    return min<=max?[min,max]:null;
  })];
}
