import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { readGraphPage, graphFilter } from "@/app/lib/graph-page";

export const dynamic = "force-dynamic";

const MAX_ID_LENGTH = 4096;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

/** A bounded, read-only view of the same database as the Inspector memory inventory.
 * The request selects a memory, never a database. Content is read through Store.getNode
 * so encryption and the existing Inspector service's namespace selection are preserved.
 */
export function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const focus = params.get("focus");
  const after = params.get("after");
  const edgeAfterText = params.get("edge_after");
  const filter=graphFilter(params);
  const options=focus===null?["after"]:["focus","edge_after","kind","state","direction","year"];
  if (!filter||[...params.keys()].some(key=>!options.includes(key)||params.getAll(key).length>1)||
      (focus !== null && (!focus || focus.length > MAX_ID_LENGTH || after !== null)) ||
      (after !== null && after.length > MAX_ID_LENGTH) ||
      (focus === null && edgeAfterText !== null) ||
      (edgeAfterText !== null && !/^(0|[1-9][0-9]*)$/.test(edgeAfterText))) {
    return json({ error: "Invalid graph cursor or memory ID." }, 400);
  }
  const edgeAfter = Number(edgeAfterText ?? 0);
  if (!Number.isSafeInteger(edgeAfter) || edgeAfter < 0) {
    return json({ error: "Invalid relationship cursor." }, 400);
  }

  try {
    const result = readGraphPage(getService().store, focus, after, edgeAfter, filter);
    return result === null ? json({ error: "Memory not found." }, 404) : json(result);
  } catch {
    return json({ error: "Could not read graph data." }, 500);
  }
}
