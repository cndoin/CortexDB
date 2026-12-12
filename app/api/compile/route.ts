import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import { recordTokenUsage } from "@/app/lib/token-usage";
import { prepareTokenizer } from "@/src/engine/local-tokenizer";

export const dynamic = "force-dynamic";

/** Token-budgeted context compilation, driven from the inspector playground. */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const query = String(body.query ?? "");
    const maxTokens = Number(body.max_tokens ?? 400);

    if (!query.trim()) {
      return NextResponse.json({ error: "a query is required" }, { status: 400 });
    }

    const service = getService();
    const countTokens = await prepareTokenizer();
    const compiled = await service.compileContextAsync(query, {
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : 400,
      guardrailReserve: Number(body.guardrail_reserve ?? 0.4),
      countTokens,
    });

    if (isLocalWrite(req, "application/json")) recordTokenUsage(service.store.db, compiled);

    return NextResponse.json({
      text: compiled.text,
      tokens: compiled.tokens,
      count_mode: countTokens ? "tokenizer" : "estimated",
      max_tokens: compiled.maxTokens,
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
      { status: 400 }
    );
  }
}
