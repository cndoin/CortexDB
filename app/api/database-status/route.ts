import { statSync } from "node:fs";
import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { projectActivity } from "@/app/lib/project-activity";
import { isLocalWrite } from "@/app/lib/local-write";
import { readResourceHistory, recordResources } from "@/app/lib/resource-history";

export const dynamic = "force-dynamic";

function status(record: boolean) {
  const service = getService();
  const db = service.store.db;
  const pageSize = Number(db.pragma("page_size", { simple: true }));
  const pages = Number(db.pragma("page_count", { simple: true }));
  const free = Number(db.pragma("freelist_count", { simple: true }));
  const wal = statSync(db.name + "-wal", { throwIfNoEntry: false })?.size ?? 0;
  const processMemory = process.memoryUsage();
  const now = Date.now();
  if (record) recordResources(db, { at: now, rss: processMemory.rss, heap: processMemory.heapUsed, wal });

  return NextResponse.json({
    scope: "inspector-process",
    schema: db.pragma("user_version", { simple: true }),
    journal: db.pragma("journal_mode", { simple: true }),
    logicalBytes: pages * pageSize,
    reusableBytes: free * pageSize,
    walBytes: wal,
    rssBytes: processMemory.rss,
    heapUsedBytes: processMemory.heapUsed,
    uptimeSeconds: Math.floor(process.uptime()),
    counts: service.stats(),
    archived: service.store.archivedCount(),
    embeddingCacheRows: service.store.embeddingStats().total,
    projectActivity: projectActivity(db.name),
    resourceHistory: readResourceHistory(db, now),
  }, { headers: { "Cache-Control": "no-store" } });
}

export function GET() {
  return status(false);
}

export function POST(request: Request) {
  if (!isLocalWrite(request, "application/json")) {
    return NextResponse.json({ error: "Expected a same-origin resource sample request." }, { status: 403 });
  }
  return status(true);
}
