import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { isLocalWrite } from "@/app/lib/local-write";
import { listCandidates, reviewCandidate } from "@/src/storage/candidate-review";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const state = params.get("state") ?? "pending";
  const after = params.get("after") ?? "";
  if ((state !== "pending" && state !== "approved" && state !== "rejected") || after.length > 36) {
    return NextResponse.json({ error: "Invalid review queue cursor or state." }, { status: 400 });
  }
  try {
    return NextResponse.json(listCandidates(getService(), state, after, 25), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "The candidate queue is unavailable." }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!isLocalWrite(request, "application/json")) return NextResponse.json({ error: "Expected same-origin JSON." }, { status: 403 });
  try {
    const { id, decision, reference } = await request.json();
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || (decision !== "approve" && decision !== "reject") ||
        (reference !== undefined && (typeof reference !== "string" || reference.length > 1024))) {
      return NextResponse.json({ error: "Invalid review decision." }, { status: 400 });
    }
    const input = typeof reference === "string" && reference.trim()
      ? { evidence: [{ kind: "user", ref: reference.trim() }] } : {};
    const service = getService();
    const now = Date.now();
    return service.withPinnedClock(now, () => NextResponse.json(reviewCandidate(service, id, decision, input, now)));
  } catch {
    return NextResponse.json({ error: "The candidate review could not be saved." }, { status: 409 });
  }
}
