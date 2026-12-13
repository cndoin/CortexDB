import { isLocalWrite } from "@/app/lib/local-write";
import { readEntities, saveEntities } from "@/src/storage/entity-directory";
import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { detectFactConflicts, EntityDirectoryError } from "../../../src/engine/conflict.js";

export const dynamic = "force-dynamic";

/**
 * Fact conflicts, from the semantic detector rather than the temporal one.
 *
 * WHY NOT `service.conflicts()`. That method reports TEMPORAL OVERLAP: two versions whose validity
 * windows intersect. Overlap is a legal state -- a fact and its exception both hold -- so reporting
 * it as a conflict trains an operator to ignore the panel. What this route reports is narrower and
 * more useful: two facts that assert INCOMPATIBLE VALUES for the same subject and attribute while
 * both are live. A replacement is not a conflict, and the distinction is the whole value of the
 * view.
 *
 * Every conflict carries a SUGGESTION and the suggestion is never applied. Resolution is a write,
 * and `suggestResolution` reports its own confidence so an operator can triage instead of trust.
 */
export async function GET(req: Request) {
  return reportFor(req);
}

export async function PUT(req: Request) {
  if (!isLocalWrite(req, "application/json")) return NextResponse.json({ error: "Expected same-origin JSON" }, { status: 415 });
  const input = await req.json().catch(() => null);
  if (!input || !Array.isArray(input.entities)) return NextResponse.json({ error: "Expected an entity list" }, { status: 400 });
  try {
    saveEntities(getService(), input);
  } catch (error) {
    if (error instanceof Error && /entity|entities|aliases/i.test(error.message)) {
      return NextResponse.json({ error: error.message }, { status: error.message.includes("changed") ? 409 : 400 });
    }
    throw error;
  }
  return reportFor(req);
}

export async function POST(req: Request) {
  const entities = await req.json().catch(() => null);
  if (!Array.isArray(entities)) return NextResponse.json({ error: "Expected an entity list" }, { status: 400 });
  return reportFor(req, entities);
}

function reportFor(req: Request, entities?: unknown[]) {
  const url = new URL(req.url);
  const topic = url.searchParams.get("topic");
  const at = url.searchParams.get("at");

  const now = at === null || at.trim() === "" ? Date.now() : Date.parse(at);
  if (!Number.isFinite(now)) {
    return NextResponse.json({ error: "at must be an ISO-8601 instant" }, { status: 400 });
  }

  const service = getService();
  const nodes = service
    .allNodesAsNodes()
    .filter((node) => topic === null || topic.trim() === "" || node.topic === topic);

  const directory = entities === undefined ? readEntities(service) : undefined;
  const effective = entities ?? directory?.entities;
  let report;
  try {
    report = detectFactConflicts(nodes, now, { entities: effective?.length ? effective : undefined });
  } catch (error) {
    if (error instanceof EntityDirectoryError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }

  return NextResponse.json({
    ...report, directory,
    note:
      report.conflicts.length === 0
        ? "no conflicts: no two live facts assert incompatible values for the same subject"
        : "suggestions are proposals, never applied. Resolving a conflict is a write and requires a person.",
  });
}
