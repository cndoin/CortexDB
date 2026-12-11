import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { COMPARISON_MODES, type ComparisonMode, type ComparisonRun } from "@/app/lib/retrieval-comparison";
import { search } from "@/src/mcp/handlers";

export const dynamic = "force-dynamic";

const supported = new Set<string>(COMPARISON_MODES);

export async function POST(req: Request) {
  const body: unknown = await req.json().catch(() => undefined);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid comparison request" }, { status: 400 });
  const { query, left, right } = body as Record<string, unknown>;
  if (typeof query !== "string" || query.trim().length === 0 || query.length > 2_000) {
    return NextResponse.json({ error: "Query must contain 1–2000 characters" }, { status: 400 });
  }
  if (typeof left !== "string" || typeof right !== "string" || left === right || !supported.has(left) || !supported.has(right)) {
    return NextResponse.json({ error: "Choose two different supported retrieval modes" }, { status: 400 });
  }

  const service = getService();
  const now = Date.now();
  const db = service.store.db;
  const changeCount = db.prepare("SELECT total_changes()").pluck();
  const snapshot = () => `${db.pragma("data_version", { simple: true })}:${changeCount.get()}`;
  const before = snapshot();
  const run = async (mode: ComparisonMode): Promise<ComparisonRun> => {
    const result = await search({ query: query.trim(), mode, top_k: 10 }, { service, now });
    return {
      retrieval_mode: mode, took_ms: result.took_ms, answerability: { verdict: result.answerability.verdict },
      ranked: result.ranked.map(({ id, content, via }) => ({ id, content, via })),
      route: result.route?.execution ? { execution: result.route.execution } : undefined,
    };
  };
  // Time each strategy independently so its run does not overlap the other strategy.
  const first = await run(left as ComparisonMode);
  const second = await run(right as ComparisonMode);
  if (before !== snapshot()) {
    return NextResponse.json({ error: "The database changed during comparison. Retry the query." }, { status: 409 });
  }
  const ids = new Set(first.ranked.map(({ id }) => id));
  return NextResponse.json({
    asOf: new Date(now).toISOString(),
    shared: second.ranked.filter(({ id }) => ids.has(id)).length,
    runs: [first, second],
  }, { headers: { "cache-control": "no-store" } });
}
