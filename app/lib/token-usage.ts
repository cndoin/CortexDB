import type Database from "better-sqlite3";

export interface TokenUsage {
  compilations: number;
  tokens: number;
  budget: number;
  omitted: number;
  incomplete: number;
  estimatedTokens: number;
  tokenizerTokens: number;
  unclassifiedTokens: number;
  byBlock: Record<string, number>;
}

type Totals = Omit<TokenUsage, "byBlock" | "unclassifiedTokens">;
const noUsage: Totals = { compilations: 0, tokens: 0, budget: 0, omitted: 0, incomplete: 0, estimatedTokens: 0, tokenizerTokens: 0 };
const max = Number.MAX_SAFE_INTEGER;

function exists(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inspector_token_usage'").pluck().get();
}

function prepare(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS inspector_token_usage (
    metric TEXT PRIMARY KEY,
    total INTEGER NOT NULL CHECK (total >= 0)
  )`);
}

function safeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readTokenUsage(db: Database.Database): TokenUsage {
  // Merely opening the statistics panel must not create a database table.
  const totals = { ...noUsage };
  const byBlock = Object.create(null) as Record<string, number>;
  const rows = exists(db)
    ? db.prepare("SELECT metric, total FROM inspector_token_usage ORDER BY metric").all() as { metric: string; total: number }[]
    : [];
  for (const { metric, total } of rows) {
    if (!safeCount(total)) throw new Error("Token usage counter is malformed or too large.");
    if (Object.hasOwn(totals, metric)) totals[metric as keyof Totals] = total;
    else if (metric.startsWith("block:")) byBlock[metric.slice(6)] = total;
  }
  if (totals.incomplete > totals.compilations || totals.estimatedTokens > totals.tokens || totals.tokenizerTokens > totals.tokens - totals.estimatedTokens) {
    throw new Error("Token usage counters are inconsistent.");
  }
  return { ...totals, unclassifiedTokens: totals.tokens - totals.estimatedTokens - totals.tokenizerTokens, byBlock };
}

export function recordTokenUsage(db: Database.Database, compiled: {
  tokens: number; maxTokens: number; omitted: readonly unknown[];
  blocks: readonly { kind: string; tokens: number }[];
  missingConstraintIds?: readonly string[];
}, countMode?: "estimated" | "tokenizer"): void {
  const entries: [string, number][] = [
    ["compilations", 1], ["tokens", compiled.tokens], ["budget", compiled.maxTokens], ["omitted", compiled.omitted.length],
    ["incomplete", compiled.tokens > compiled.maxTokens || (compiled.missingConstraintIds?.length ?? 0)>0 ? 1 : 0],
    ...compiled.blocks.map(block=>["block:"+block.kind,block.tokens] as [string,number]),
  ];
  if (countMode) entries.push([countMode==="estimated"?"estimatedTokens":"tokenizerTokens",compiled.tokens]);
  if (entries.some(([metric,n]) => metric.length>100 || !safeCount(n))) throw new Error("Invalid token usage increment.");
  // Creation and all increments are one transaction; a corrupt/overflowing
  // counter cannot leave a partially updated total.
  db.transaction(() => {
    prepare(db);
    const add = db.prepare(`INSERT INTO inspector_token_usage (metric, total) VALUES (?, ?)
      ON CONFLICT(metric) DO UPDATE SET total = inspector_token_usage.total + excluded.total
      WHERE typeof(inspector_token_usage.total)='integer' AND inspector_token_usage.total >= 0
        AND inspector_token_usage.total <= ? - excluded.total`);
    for (const [metric,n] of entries) {
      if (add.run(metric,n,max).changes!==1) throw new Error("Token usage counter cannot be safely incremented.");
    }
  }).immediate();
}

export function clearTokenUsage(db: Database.Database): void {
  if (exists(db)) db.prepare("DELETE FROM inspector_token_usage").run();
}
