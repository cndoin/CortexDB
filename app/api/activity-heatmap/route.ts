import { NextResponse } from "next/server";
import { readActivityHeatmap } from "@/app/lib/activity-heatmap";
import { getService } from "@/app/lib/service";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  const raw = new URL(request.url).searchParams.get("days") ?? "7";
  if (raw !== "7" && raw !== "30") {
    return NextResponse.json({ error: "days must be 7 or 30" }, { status: 400 });
  }
  try {
    return NextResponse.json(readActivityHeatmap(getService().store.db, raw === "7" ? 7 : 30), {
      headers: {"Cache-Control": "no-store"}
    });
  } catch {
    return NextResponse.json({error: "Activity unavailable"}, {status: 503});
  }
}
