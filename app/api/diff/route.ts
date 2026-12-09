import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";

export const dynamic = "force-dynamic";

/**
 * Two points in time, and what changed between them.
 *
 * WHY THIS IS A SERVER ROUTE AND NOT CLIENT-SIDE FILTERING. The client already has every node, so it could compute
 * this itself -- and that is exactly the trap: the correctness of a bi-temporal comparison belongs next to the
 * interval semantics that define it, not duplicated in a React component where it will drift. The rule this route
 * implements is the same half-open `[start, end)` rule the engine uses, in one place.
 *
 * THE FOUR ANSWERS A USER ACTUALLY WANTS, and each is a distinct set:
 *
 *   added       true at `before`, not yet true at `before`... i.e. became true in (before, after]
 *   removed     true at `before`, no longer true at `after`
 *   changed     a fact whose ID survived but whose CONTENT differs -- only possible across a supersession chain
 *   unchanged   true at both, same content
 *
 * A fact that was superseded and its replacement are in the same `topic` but different IDs, so `added`/`removed`
 * alone would report a correction as two unrelated events. `changed` is what pairs them, and it pairs by the
 * `replaces` relationship rather than by string similarity -- proximity heuristics would merge unrelated facts.
 */

interface TimelineNode {
  id: string;
  content: string;
  valid_from: string;
  valid_to: string | null;
  recorded_at: string;
  invalidated_at: string | null;
  topic: string;
  is_guardrail: boolean;
  activity: number;
  current: boolean;
  future: boolean;
}

/** True when the fact's VALID interval contains `at`, using the engine's half-open rule. */
function trueAt(node: TimelineNode, at: number): boolean {
  const from = Date.parse(node.valid_from);
  if (Number.isFinite(from) && from > at) return false;
  if (node.valid_to !== null) {
    const to = Date.parse(node.valid_to);
    // Half-open: the interval includes `valid_from` and excludes `valid_to`. An off-by-one here would report a
    // fact as changed at the exact instant it was superseded, which is when a user is most likely to look.
    if (Number.isFinite(to) && to <= at) return false;
  }
  // A fact that was invalidated in TRANSACTION time is no longer believed, even where its valid interval still
  // covers `at`. Both clocks have to agree that it was the accepted version.
  if (node.invalidated_at !== null) {
    const invalidated = Date.parse(node.invalidated_at);
    if (Number.isFinite(invalidated) && invalidated <= at) return false;
  }
  return true;
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const beforeRaw = url.searchParams.get("before");
  const afterRaw = url.searchParams.get("after");

  const now = Date.now();
  const after = afterRaw === null ? now : Date.parse(afterRaw);
  const before = beforeRaw === null ? after - 7 * 86_400_000 : Date.parse(beforeRaw);

  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    // A caller that sent "yesterday" needs to be told the format, not given an empty diff that looks like "nothing
    // changed".
    return NextResponse.json(
      { error: "before and after must be ISO timestamps or empty for defaults" },
      { status: 400 },
    );
  }
  if (before > after) {
    return NextResponse.json({ error: "before must not be later than after" }, { status: 400 });
  }

  const service = getService();
  const nodes = service.timeline() as TimelineNode[];

  const heldBefore = new Map<string, TimelineNode>();
  const heldAfter = new Map<string, TimelineNode>();
  for (const node of nodes) {
    if (trueAt(node, before)) heldBefore.set(node.id, node);
    if (trueAt(node, after)) heldAfter.set(node.id, node);
  }

  const added = [...heldAfter.values()]
    .filter((node) => !heldBefore.has(node.id))
    .map(summarise);
  const removed = [...heldBefore.values()]
    .filter((node) => !heldAfter.has(node.id))
    .map(summarise);

  // The supersession chains that connect an entry in `removed` to one in `added`. Read from the store's edges so
  // the pairing is the recorded relationship, not a guess about which two sentences look alike.
  const superseded = new Map<string, string>();
  for (const edge of service.store.allEdges()) {
    const kind = String(edge.kind);
    if (kind === "REPLACED_BY" || kind === "SUPERSEDES") {
      superseded.set(String(edge.from_id), String(edge.to_id));
    }
  }

  const addedByOld = new Map<string, string>();
  for (const [oldId, newId] of superseded) {
    if (heldBefore.has(oldId) && heldAfter.has(newId)) addedByOld.set(oldId, newId);
  }

  const changed = [...addedByOld.entries()]
    .map(([oldId, newId]) => {
      const oldNode = heldBefore.get(oldId)!;
      const newNode = heldAfter.get(newId)!;
      return {
        from: summarise(oldNode),
        to: summarise(newNode),
        topic: newNode.topic,
        // The text diff is the point of a version comparison; a "3 facts changed" count is not actionable.
        content_changed: oldNode.content !== newNode.content,
      };
    })
    .sort((a, b) => a.topic.localeCompare(b.topic));

  const unchanged = [...heldAfter.values()]
    .filter((node) => heldBefore.get(node.id)?.content === node.content)
    .map(summarise);

  return NextResponse.json({
    before: new Date(before).toISOString(),
    after: new Date(after).toISOString(),
    counts: {
      before: heldBefore.size,
      after: heldAfter.size,
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      unchanged: unchanged.length,
    },
    added,
    removed,
    changed,
    unchanged,
  });
}

function summarise(node: TimelineNode) {
  return {
    id: node.id,
    content: node.content,
    topic: node.topic,
    is_guardrail: node.is_guardrail,
    valid_from: node.valid_from,
    valid_to: node.valid_to,
    recorded_at: node.recorded_at,
    invalidated_at: node.invalidated_at,
  };
}
