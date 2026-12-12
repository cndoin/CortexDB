import type Database from "better-sqlite3";

export interface TokenUsage {
  compilations: number;
  tokens: number;
  budget: number;
  omitted: number;
  byBlock: Record<string, number>;
}

type Totals = Omit<TokenUsage, "byBlock">;
const noUsage: Totals = { compilations: 0, tokens: 0, budget: 0, omitted: 0 };

function prepare(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS inspector_token_usage (
    metric TEXT PRIMARY KEY,
    total INTEGER NOT NULL CHECK (total >= 0)
  )`);
}

export function readTokenUsage(db: Database.Database): TokenUsage {
  prepare(db);
  const totals = { ...noUsage };
  const byBlock = Object.create(null) as Record<string, number>;
  const rows = db.prepare("SELECT metric, total FROM inspector_token_usage ORDER BY metric").all() as { metric: string; total: number }[];
  for (const { metric, total } of rows) {
    if (Object.hasOwn(totals, metric)) totals[metric as keyof Totals] = total;
    else if (metric.startsWith("block:")) byBlock[metric.slice(6)] = total;
  }
  return { ...totals, byBlock };
}

export function recordTokenUsage(db: Database.Database, compiled: {
  tokens: number; maxTokens: number; omitted: readonly unknown[];
  blocks: readonly { kind: string; tokens: number }[];
}): void {
  prepare(db);
  const add = db.prepare(`INSERT INTO inspector_token_usage (metric, total) VALUES (?, ?)
    ON CONFLICT(metric) DO UPDATE SET total = inspector_token_usage.total + excluded.total`);
  db.transaction(() => {
    add.run("compilations", 1);
    add.run("tokens", compiled.tokens);
    add.run("budget", compiled.maxTokens);
    add.run("omitted", compiled.omitted.length);
    for (const block of compiled.blocks) add.run(`block:${block.kind}`, block.tokens);
  })();
}

export function clearTokenUsage(db: Database.Database): void {
  prepare(db);
  db.prepare("DELETE FROM inspector_token_usage").run();
}
