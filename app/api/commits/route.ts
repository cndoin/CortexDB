import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { isLocalWrite } from "@/app/lib/local-write";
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

    if (body.action === "rollback-preview" || body.action === "rollback") {
      if (!isLocalWrite(req, "application/json")) {
        return NextResponse.json({ error: "Expected a same-origin JSON request." }, { status: 415 });
      }
      const db = service.store.db;
      const handle = db.transaction(() => {
        const commits = service.store.rollbackCandidates(commitId);
        const revision = [db.pragma("data_version", { simple: true }), db.prepare("SELECT total_changes()").pluck().get()];
        const receipt = createHash("sha256").update(JSON.stringify([commitId, commits, revision])).digest("hex");
        if (body.action === "rollback-preview") {
          const changes = commits.length > 0 ? service.diff(commitId).changes : [];
          return NextResponse.json({ commitId, commits, changes, receipt }, { headers: { "Cache-Control": "no-store" } });
        }
        if (body.receipt !== receipt || commits.length === 0) {
          return NextResponse.json({ error: "The rollback requires a current preview." }, { status: 409 });
        }
        const result = service.rollback(commitId);
        return NextResponse.json({ ...result, rolled_back_to: commitId });
      });
      return body.action === "rollback" ? handle.immediate() : handle.deferred();
    }

    return NextResponse.json(service.diff(commitId));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 400 }
    );
  }
}
