/** Read-only distribution of persisted ledger commits, not model calls or inferred usage. */
import type Database from "better-sqlite3";

const DAY = 86_400_000;
export type DistributionDays = 7 | 30;
/** Fixed bands permit comparison across different windows without adaptive bin edges. */
export const ACTIVITY_BANDS = [
  { min: 0, max: 0 },
  { min: 1, max: 1 },
  { min: 2, max: 4 },
  { min: 5, max: 9 },
  { min: 10, max: 24 },
  { min: 25, max: 99 },
  { min: 100, max: null },
] as const;
export interface DistributionCell { commits: number; operations: number }
export interface ActivityDistribution {
  asOf: string;
  start: string;
  days: DistributionDays;
  /** UTC calendar days in increasing order. The final column is partial as of asOf. */
  columns: { day: string; partial: boolean }[];
  /** Rows ordered exactly as ACTIVITY_BANDS; each row has one cell per column. */
  rows: { min: number; max: number | null; cells: DistributionCell[] }[];
  totals: DistributionCell;
  /** Count of commits only, not operations, for each exclusion status. */
  excluded: { beforeWindow: number; future: number; malformed: number };
  ledgerCommits: number;
}

function windowStart(now: number, days: DistributionDays): number {
  return Math.floor(now / DAY) * DAY - (days - 1) * DAY;
}

function isoDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/**
 * The ledger writes UTC ISO timestamps. Also accept historical rows with explicit numeric
 * offsets and up to millisecond precision. Reject ambiguous dates, relative SQL keywords,
 * time-only values, impossible dates and 24:00 rather than counting them as real activity.
 * SQLite's julianday alone accepts e.g. "now" or normalizes impossible calendar dates.
 */
export const LEDGER_TIMESTAMP_JD = `CASE WHEN
  substr(created_at,1,19) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]'
  AND strftime('%Y-%m-%d', substr(created_at,1,10), '+0 days') = substr(created_at,1,10)
  AND substr(created_at,12,2) <= '23'
  AND substr(created_at,15,2) <= '59'
  AND substr(created_at,18,2) <= '59'
  AND (
    (substr(created_at,-1) = 'Z' AND (
      length(created_at) = 20 OR
      (length(created_at) BETWEEN 22 AND 24 AND substr(created_at,20,1) = '.'
        AND substr(created_at,21,length(created_at)-21) NOT GLOB '*[^0-9]*')
    )) OR
    (substr(created_at,-6) GLOB '[+-][0-9][0-9]:[0-9][0-9]' AND (
      length(created_at) = 25 OR
      (length(created_at) BETWEEN 27 AND 29 AND substr(created_at,20,1) = '.'
        AND substr(created_at,21,length(created_at)-26) NOT GLOB '*[^0-9]*')
    ))
  ) THEN julianday(created_at) END`;

/** Counts are aggregated in SQLite, in a single read snapshot. No content is selected. */
export function readActivityDistribution(db: Database.Database, days: DistributionDays, now = Date.now()): ActivityDistribution {
  if ((days !== 7 && days !== 30) || !Number.isFinite(now)) throw new Error("Invalid activity window");
  const start = windowStart(now, days);
  const asOf = new Date(now).toISOString();
  const startIso = new Date(start).toISOString();
  const columns = Array.from({length: days}, (_, i) => ({ day: isoDay(start + i * DAY), partial: i === days - 1 }));
  const rows = ACTIVITY_BANDS.map(band => ({...band, cells: columns.map(() => ({commits: 0, operations: 0}))}));
  const totals = {commits: 0, operations: 0};
  const excluded = {beforeWindow: 0, future: 0, malformed: 0};
  // Scans ledger timestamps (offset-safe classification cannot use a plain text range);
  // only in-window rows probe idx_ops_commit. At most 7*30+3 grouped rows return to JS.
  const entries = db.prepare(`
    WITH classified AS MATERIALIZED (
      SELECT id, ${LEDGER_TIMESTAMP_JD} AS jd FROM memory_commits
    ), placed AS MATERIALIZED (
      SELECT id, jd, CASE
          WHEN jd IS NULL THEN 'malformed'
          WHEN jd > julianday(?) THEN 'future'
          WHEN jd < julianday(?) THEN 'beforeWindow'
          ELSE 'window' END AS status
      FROM classified
    ), measured AS MATERIALIZED (
      SELECT status,
        CASE WHEN status = 'window' THEN strftime('%Y-%m-%d', jd) END AS day,
        CASE WHEN status = 'window' THEN (SELECT COUNT(*) FROM commit_ops o WHERE o.commit_id = placed.id) END AS operations
      FROM placed
    ), binned AS (
      SELECT status, day, operations, CASE
        WHEN operations IS NULL THEN NULL
        WHEN operations = 0 THEN 0
        WHEN operations = 1 THEN 1
        WHEN operations <= 4 THEN 2
        WHEN operations <= 9 THEN 3
        WHEN operations <= 24 THEN 4
        WHEN operations <= 99 THEN 5
        ELSE 6 END AS band
      FROM measured
    )
    SELECT status, day, band, COUNT(*) AS commits, COALESCE(SUM(operations),0) AS operations
    FROM binned GROUP BY status, day, band
  `).all(asOf, startIso) as {status: "window" | keyof typeof excluded; day: string | null; band: number | null; commits: number; operations: number}[];
  const indexByDay = new Map(columns.map(({day}, index) => [day, index]));
  let ledgerCommits = 0;
  for (const {status, day, band, commits, operations} of entries) {
    ledgerCommits += commits;
    if (status !== "window") { excluded[status] += commits; continue; }
    const column = day === null ? undefined : indexByDay.get(day);
    if (column === undefined || band === null || !rows[band]) throw new Error("Unplaced activity group");
    rows[band].cells[column] = {commits, operations};
    totals.commits += commits;
    totals.operations += operations;
  }
  return {asOf,start:startIso,days,columns,rows,totals,excluded,ledgerCommits};
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function canonicalIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

/** Fail closed on malformed/inconsistent API results rather than painting fabricated zero cells. */
export function parseActivityDistribution(value: unknown, days: DistributionDays): ActivityDistribution | null {
  if (!value || typeof value !== "object" || (days !== 7 && days !== 30)) return null;
  const v = value as ActivityDistribution;
  if (v.days !== days || !canonicalIso(v.asOf) || !canonicalIso(v.start)) return null;
  const now = Date.parse(v.asOf), start = Date.parse(v.start);
  if (start !== windowStart(now, days) || !Array.isArray(v.columns) || v.columns.length !== days ||
      !v.columns.every((col, i) => col && col.day === isoDay(start + i * DAY) && col.partial === (i === days - 1))) return null;
  if (!Array.isArray(v.rows) || v.rows.length !== ACTIVITY_BANDS.length) return null;
  let commits = 0, operations = 0;
  for (let i = 0; i < ACTIVITY_BANDS.length; i++) {
    const row = v.rows[i], band = ACTIVITY_BANDS[i];
    if (!row || row.min !== band.min || row.max !== band.max || !Array.isArray(row.cells) || row.cells.length !== days) return null;
    for (const cell of row.cells) {
      if (!cell || !count(cell.commits) || !count(cell.operations) ||
          (cell.commits === 0 && cell.operations !== 0) ||
          BigInt(cell.operations) < BigInt(cell.commits) * BigInt(band.min) ||
          (band.max !== null && BigInt(cell.operations) > BigInt(cell.commits) * BigInt(band.max))) return null;
      commits += cell.commits;
      operations += cell.operations;
    }
  }
  if (!count(commits) || !count(operations) || !v.totals || v.totals.commits !== commits || v.totals.operations !== operations ||
      !v.excluded || !count(v.excluded.beforeWindow) || !count(v.excluded.future) || !count(v.excluded.malformed) ||
      !count(v.ledgerCommits) || v.ledgerCommits !== commits + v.excluded.beforeWindow + v.excluded.future + v.excluded.malformed) return null;
  return v;
}
