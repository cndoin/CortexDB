import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import { clearTokenUsage, readTokenUsage } from "@/app/lib/token-usage";

export const dynamic = "force-dynamic";

export function GET() {
  return NextResponse.json(readTokenUsage(getService().store.db), { headers: { "Cache-Control": "no-store" } });
}

export function POST(request: Request) {
  if (!isLocalWrite(request, "application/json")) {
    return NextResponse.json({ error: "Expected a same-origin JSON request." }, { status: 415 });
  }
  clearTokenUsage(getService().store.db);
  return new Response(null, { status: 204 });
}
