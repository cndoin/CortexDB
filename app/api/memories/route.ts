import { NextResponse } from "next/server";
import { getService,inspectorReadOnly } from "@/app/lib/service";
import { inventoryPage } from "@/app/lib/inspector-inventory";
import { isLocalWrite } from "@/app/lib/local-write";
import { correctMemory, StudioError } from "@/app/lib/studio-revisions";
import type { EdgeKind } from "@/src/engine/types";

export const dynamic = "force-dynamic";

/** Memory inventory: every node with its bi-temporal state and current activity weight. */
export function GET():Promise<NextResponse>;
export function GET(request:Request):Promise<NextResponse>;
export async function GET(request?: Request) {
  const service = getService();
  const view=request?.headers.get("X-Cortex-Inventory");
  if(view&&request){
    const cursor=request.headers.get("X-Cortex-Cursor")??"0";
    let term:string;
    try{term=decodeURIComponent(request.headers.get("X-Cortex-Filter")??"");}
    catch{return NextResponse.json({error:"Invalid filter."},{status:400});}
    if((view!=="preview"&&view!=="timeline")||!/^\d+$/.test(cursor)||!Number.isSafeInteger(+cursor)||term.length>500)
      return NextResponse.json({error:"Invalid inventory page."},{status:400});
    const env=process.env;
    const demo=env.CORTEXDB_DEMO==="1"&&!env.CORTEXDB_PATH&&env.CORTEXDB_NAMESPACE===undefined;
    return NextResponse.json({...inventoryPage(service,view,+cursor,term),
      library:{demo,sample:!!env.CORTEXDB_STUDIO_SAMPLE_HOME,group:env.CORTEXDB_AGENT_GROUP??null,readOnly:inspectorReadOnly()}},
      {headers:{"Cache-Control":"no-store","Vary":"X-Cortex-Inventory, X-Cortex-Cursor, X-Cortex-Filter"}});
  }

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
        try {
          return NextResponse.json(correctMemory(service,id,original,content,now));
        } catch (error) {
          if (!(error instanceof StudioError)) throw error;
          return NextResponse.json({error: error.status===409
            ? "This memory is unavailable for correction. Refresh the timeline."
            : error.status===403 ? "The library is read-only."
            : "Enter a corrected memory of up to 64,000 characters."}, {status:error.status});
        }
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
