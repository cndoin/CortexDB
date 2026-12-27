import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import { InspectorRequestError, readInspectorJson, inspectorQuery, inspectorTopK } from "@/app/lib/inspector-request";

export const dynamic = "force-dynamic";

/**
 * The graph walk, exposed for inspection.
 *
 * Returns the seed vector, the per-iteration residual curve, the redirects that fired and
 * the final ranking with each node's provenance. This is the panel that makes the algorithm
 * legible instead of a black box.
 */
export async function POST(req: Request) {
  if (!isLocalWrite(req, "application/json")) return NextResponse.json({error:"Expected same-origin JSON"},{status:415});
  try {
    const body = await readInspectorJson(req);
    const query = inspectorQuery(body);
    const topK = inspectorTopK(body);
    const service = getService();
    const { trace, nodes } = await service.querySnapshotAsync(query, { topK, signal: req.signal });

    return NextResponse.json({
      query,
      embedding_model: "embeddingModel" in trace ? trace.embeddingModel : null,
      iterations: trace.iterations,
      converged: trace.converged,
      residual: trace.residual,
      took_ms: trace.tookMs,
      frames: trace.frames,
      seeds: trace.seeds.slice(0, 12).map((seed) => ({
        id: seed.id,
        seedScore: seed.seedScore,
        activity: seed.activity,
        content: nodes.get(seed.id)?.content ?? "",
      })),
      redirects: trace.redirects
        .filter((redirect) => redirect.energy > 0)
        .map((redirect) => ({
          ...redirect,
          from_content: nodes.get(redirect.from)?.content ?? "",
          to_content: nodes.get(redirect.to)?.content ?? "",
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
      { status: error instanceof InspectorRequestError ? error.status : 503 }
    );
  }
}
