import type Database from "better-sqlite3";
import { classify, type RoutePlan } from "../engine/router.js";

export const RATED_ROUTE_PATHS = ["lexical", "entity", "graph", "vector", "temporal"] as const;
export type RatedRoutePath = typeof RATED_ROUTE_PATHS[number];

interface Vote {
  intent: RoutePlan["intent"];
  path: RatedRoutePath;
  helpful: 0 | 1;
}

export function recordRouteFeedback(
  db: Database.Database,
  input: { query: string; path: RatedRoutePath; helpful: boolean; requestId: string; now: number },
) {
  const { intent } = classify(input.query, input.now);
  const vote: Vote = { intent, path: input.path, helpful: input.helpful ? 1 : 0 };
  return db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS route_feedback (
      id INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      intent TEXT NOT NULL,
      path TEXT NOT NULL,
      helpful INTEGER NOT NULL CHECK (helpful IN (0, 1))
    );
    CREATE INDEX IF NOT EXISTS route_feedback_intent ON route_feedback (intent, id);`);
    const result = db.prepare(`INSERT INTO route_feedback (request_id, intent, path, helpful)
      VALUES (?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`)
      .run(input.requestId, vote.intent, vote.path, vote.helpful);
    if (!result.changes) {
      const prior = db.prepare("SELECT intent, path, helpful FROM route_feedback WHERE request_id = ?")
        .get(input.requestId) as Vote;
      if (prior.intent !== vote.intent || prior.path !== vote.path || prior.helpful !== vote.helpful) {
        throw new Error("request_id already identifies different routing feedback");
      }
    }
    return { intent, path: vote.path, helpful: input.helpful, recorded: result.changes === 1 };
  }).immediate();
}

export function applyRouteFeedback(db: Database.Database, plan: RoutePlan): void {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'route_feedback' AND type = 'table'").get()) return;
  const stats = db.prepare(`
    SELECT path, COUNT(*) AS votes, SUM(helpful) AS positive
    FROM (SELECT path, helpful FROM route_feedback WHERE intent = ? ORDER BY id DESC LIMIT 128)
    GROUP BY path
  `).all(plan.intent) as { path: RatedRoutePath; votes: number; positive: number }[];
  const byPath = new Map(stats.map((stat) => [stat.path, stat]));
  for (const candidate of plan.paths) {
    if (candidate.path === "guardrail" || candidate.path === "redirect") continue;
    const stat = byPath.get(candidate.path);
    if (!stat || stat.votes < 5) continue;
    const adjustment = 0.25 * (2 * stat.positive - stat.votes) / (stat.votes + 8);
    candidate.weight *= 1 + adjustment;
    plan.reasons.push(`project feedback adjusted ${candidate.path} by ${Math.round(adjustment * 100)}% (${stat.votes} ratings)`);
  }
  // Keep the router's documented execution order after changing weights.
  plan.paths.sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));
}
