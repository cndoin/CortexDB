import { NextResponse } from "next/server";
import { readActivityDistribution } from "@/app/lib/activity-distribution";
import { getService } from "@/app/lib/service";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };
export function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("days") ?? "7";
  if (raw !== "7" && raw !== "30") {
    return NextResponse.json({ error: "days must be 7 or 30" }, { status: 400, headers });
  }
  try {
    return NextResponse.json(readActivityDistribution(getService().store.db, raw === "7" ? 7 : 30), { headers });
  } catch {
    return NextResponse.json({ error: "Activity distribution unavailable" }, { status: 503, headers });
  }
}
