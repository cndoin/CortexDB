import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import { InspectorRequestError, readInspectorJson, inspectorQuery, inspectorCompileOptions } from "@/app/lib/inspector-request";
import { recordTokenUsage } from "@/app/lib/token-usage";
import { prepareTokenizer } from "@/src/engine/local-tokenizer";

export const dynamic = "force-dynamic";

/** Token-budgeted context compilation, driven from the inspector playground. */
export async function POST(req: Request) {
  if (!isLocalWrite(req, "application/json")) return NextResponse.json({error:"Expected same-origin JSON"},{status:415});
  try {
    const body = await readInspectorJson(req);
    const query = inspectorQuery(body);
    const options = inspectorCompileOptions(body);
    const service = getService();
    const countTokens = await prepareTokenizer();
    const compiled = await service.compileContextAsync(query, { ...options, countTokens });
    // A counter write failure does not erase the successfully calculated context.
    let telemetryRecorded = true;
    try { recordTokenUsage(service.store.db, compiled, countTokens ? "tokenizer" : "estimated"); }
    catch { telemetryRecorded = false; }

    return NextResponse.json({
      text: compiled.text,
      tokens: compiled.tokens,
      count_mode: countTokens ? "tokenizer" : "estimated",
      max_tokens: compiled.maxTokens,
      telemetry_recorded: telemetryRecorded,
      missing_constraint_ids: compiled.missingConstraintIds,
      blocks: compiled.blocks.map((block) => ({
        kind: block.kind,
        tokens: block.tokens,
        items: block.items.map((item) => ({
          id: item.id,
          content: item.content,
          score: item.score,
        })),
      })),
      omitted: compiled.omitted,
      deduplicated: compiled.deduplicated,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: error instanceof InspectorRequestError ? error.status : 503 }
    );
  }
}
