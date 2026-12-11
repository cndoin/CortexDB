import { statSync } from "node:fs";
import { NextResponse } from "next/server";
import { getService } from "@/app/lib/service";
import { projectActivity } from "@/app/lib/project-activity";

export const dynamic = "force-dynamic";

export function GET() {
  const service = getService();
  const db = service.store.db;
  const pageSize = Number(db.pragma("page_size", { simple: true }));
  const pages = Number(db.pragma("page_count", { simple: true }));
  const free = Number(db.pragma("freelist_count", { simple: true }));
  const wal = statSync(db.name + "-wal", { throwIfNoEntry: false })?.size ?? 0;
  const processMemory = process.memoryUsage();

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
  }, { headers: { "Cache-Control": "no-store" } });
}
