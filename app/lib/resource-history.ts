import type Database from "better-sqlite3";

export interface ResourceSample {
  at: number;
  rss: number;
  heap: number;
  wal: number;
}

const bucketMs = 5 * 60_000;
const keepMs = 7 * 24 * 60 * 60_000;

export function recordResources(db: Database.Database, sample: ResourceSample): void {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS inspector_resource_history (
      bucket INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      rss INTEGER NOT NULL,
      heap INTEGER NOT NULL,
      wal INTEGER NOT NULL
    )`);
    db.prepare(`INSERT INTO inspector_resource_history (bucket, at, rss, heap, wal)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(bucket) DO UPDATE SET
        at = excluded.at, rss = excluded.rss, heap = excluded.heap, wal = excluded.wal
      WHERE excluded.at > inspector_resource_history.at`)
      .run(Math.floor(sample.at / bucketMs), sample.at, sample.rss, sample.heap, sample.wal);
    db.prepare("DELETE FROM inspector_resource_history WHERE bucket < ?")
      .run(Math.floor((sample.at - keepMs) / bucketMs));
  }).immediate();
}

export function readResourceHistory(db: Database.Database, now: number): ResourceSample[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'inspector_resource_history' AND type = 'table'").get()) return [];
  const rows = db.prepare(`SELECT at, rss, heap, wal FROM inspector_resource_history
    WHERE bucket >= ? AND bucket <= ? ORDER BY bucket DESC LIMIT 288`)
    .all(Math.floor((now - keepMs) / bucketMs), Math.floor(now / bucketMs)) as ResourceSample[];
  return rows.reverse();
}
