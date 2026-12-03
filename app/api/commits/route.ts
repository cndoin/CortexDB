import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";

export const dynamic = "force-dynamic";

/** Commit history. Newest first, exactly as `memory_log` returns it over MCP. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const limitParam = url.searchParams.get("limit");
  const limit = limitParam === null || limitParam.trim() === "" ? 50 : Number(limitParam);

  const service = getService();
  return NextResponse.json({
    commits: service.log(Number.isInteger(limit) ? limit : 50),
  });
}

/** One commit's diff, or a rollback. */
export async function POST(req: Request) {
  try {
    const body = await req.json();
    const commitId = Number(body.commit_id);

    if (!Number.isInteger(commitId)) {
      return NextResponse.json({ error: "commit_id is required" }, { status: 400 });
    }

    const service = getService();

    if (body.action === "rollback") {
      const result = service.rollback(commitId);
      return NextResponse.json({ ...result, rolled_back_to: commitId });
    }

    return NextResponse.json(service.diff(commitId));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 }
    );
  }
}
