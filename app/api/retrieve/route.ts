import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";

export const dynamic = "force-dynamic";

/**
 * The graph walk, exposed for inspection.
 *
 * Returns the seed vector, the per-iteration residual curve, the redirects that fired and
 * the final ranking with each node's provenance. This is the panel that makes the algorithm
 * legible instead of a black box.
 */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const query = String(body.query ?? "");
    const service = getService();

    if (!query.trim()) {
      return NextResponse.json({ error: "a query is required" }, { status: 400 });
    }

    const trace = await service.queryAsync(query, { topK: Number(body.topK ?? 10) });

    return NextResponse.json({
      query,
      embedding_model: trace.embeddingModel ?? null,
      iterations: trace.iterations,
      converged: trace.converged,
      residual: trace.residual,
      took_ms: trace.tookMs,
      frames: trace.frames,
      seeds: trace.seeds.slice(0, 12).map((seed) => ({
        id: seed.id,
        seedScore: seed.seedScore,
        activity: seed.activity,
        content: service.store.getNode(seed.id)?.content ?? "",
      })),
      redirects: trace.redirects
        .filter((redirect) => redirect.energy > 0)
        .map((redirect) => ({
          ...redirect,
          from_content: service.store.getNode(redirect.from)?.content ?? "",
          to_content: service.store.getNode(redirect.to)?.content ?? "",
        })),
      ranked: trace.ranked.map((entry, index) => ({
        position: index + 1,
        id: entry.node.id,
        content: entry.node.content,
        score: entry.score,
        rawScore: entry.rawScore,
        seedScore: entry.seedScore,
        activity: entry.activity,
        via: entry.via,
        is_guardrail: entry.node.is_guardrail,
      })),
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 }
    );
  }
}
