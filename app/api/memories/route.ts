import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import type { EdgeKind } from "@/src/engine/types";

export const dynamic = "force-dynamic";

/** Memory inventory: every node with its bi-temporal state and current activity weight. */
export async function GET() {
  const service = getService();

  const nodes = service.timeline();
  const edges = service.store.allEdges();

  return NextResponse.json({
    stats: service.stats(),
    nodes,
    edges: edges.map((edge) => ({
      id: Number(edge.id),
      from: String(edge.from_id),
      to: String(edge.to_id),
      kind: String(edge.kind),
      weight: Number(edge.weight),
      coactivation_count: Number(edge.coactivation_count),
    })),
  });
}

/** Write a fact, supersede facts, or link facts, straight from the inspector. */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const service = getService();

    if (body.action === "link") {
      const result = service.recordCausal(
        String(body.from),
        String(body.to),
        String(body.kind) as EdgeKind
      );
      return NextResponse.json(result);
    }

    const result = service.upsert({
      content: String(body.content ?? ""),
      request_id: req.headers.get("Idempotency-Key") ?? undefined,
      source: body.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED",
      is_guardrail: Boolean(body.is_guardrail),
      replaces: Array.isArray(body.replaces) ? body.replaces.map(String) : [],
      topic: String(body.topic ?? ""),
    });

    return NextResponse.json({
      id: result.node.id,
      superseded: result.superseded,
      commit: result.commit,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 }
    );
  }
}
