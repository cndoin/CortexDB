import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import type { EdgeKind } from "@/src/engine/types";

export const dynamic = "force-dynamic";

/** Memory inventory: every node with its bi-temporal state and current activity weight. */
export async function GET() {
  const service = getService();

  // Archive state is a storage/UI concern, distinct from bi-temporal validity. Keep
  // timeline() and the SDK contract unchanged; fetch archive flags in one query.
  const archived = new Map((service.store.db.prepare("SELECT id, archived_at FROM memory_nodes WHERE archived_at IS NOT NULL").all() as
    { id: string; archived_at: string }[]).map(row => [row.id, row.archived_at]));
  const nodes = service.timeline().map(node => ({ ...node, archived_at: archived.get(node.id) ?? null }));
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
  // Every write branch shares the Inspector's existing same-origin JSON gate.
  // Guard before parsing or opening the database, including plain upserts and links.
  if (!isLocalWrite(req, "application/json")) {
    return NextResponse.json({ error: "Expected a same-origin JSON request." }, { status: 415 });
  }
  try {
    const body = await req.json();
    const service = getService();
    const now = Date.now();
    return service.withPinnedClock(now, () => {

      if (body.action === "correct") {
        const { id, original, content } = body;
        if (typeof id !== "string" || typeof original !== "string" || typeof content !== "string" ||
            !content.trim() || content.trim() === original || content.length > 64_000) {
          return NextResponse.json({ error: "Enter a corrected memory of up to 64,000 characters." }, { status: 400 });
        }
        return service.store.db.transaction(() => {
          const row = service.store.getNode(id);
          if (!row || row.content !== original || row.invalidated_at !== null || row.archived_at ||
              Number(row.is_guardrail) === 1 || row.valid_to !== null || Date.parse(String(row.valid_from)) >= now || Date.parse(String(row.recorded_at)) > now) {
            return NextResponse.json({ error: "This memory is unavailable for correction. Refresh the timeline." }, { status: 409 });
          }
          const result = service.upsert({ content, source: "USER_STATED", topic: String(row.topic ?? ""), replaces: [id], strict_replaces:true });
          if (!result.superseded.includes(id)) throw new Error("The replacement must begin after the original memory.");
          return NextResponse.json({ id: result.node.id, superseded: result.superseded, replacement_outcomes:result.replacement_outcomes });
        }).immediate();
      }
      if (body.action === "link") {
        const result = service.recordCausal(
          String(body.from),
          String(body.to),
          String(body.kind) as EdgeKind
        );
        return NextResponse.json(result);
      }

      if (body.strict_replaces !== undefined && typeof body.strict_replaces !== "boolean") {
        return NextResponse.json({error:"strict_replaces must be a boolean"}, {status:400});
      }
      if (body.strict_replaces && (!Array.isArray(body.replaces) ||
          body.replaces.some((id:unknown)=>typeof id !== "string" || !id.trim()))) {
        return NextResponse.json({error:"strict_replaces requires replacement ID strings"}, {status:400});
      }
      const result = service.upsert({
        content: String(body.content ?? ""),
        request_id: req.headers.get("Idempotency-Key") ?? undefined,
        source: body.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED",
        is_guardrail: Boolean(body.is_guardrail),
        replaces: Array.isArray(body.replaces) ? body.replaces.map(String) : [],
        strict_replaces: body.strict_replaces,
        topic: String(body.topic ?? ""),
      });

      return NextResponse.json({
        id: result.node.id,
        superseded: result.superseded,
        ...(result.replacement_outcomes && {replacement_outcomes:result.replacement_outcomes}),
        commit: result.commit,
      });
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 }
    );
  }
}
