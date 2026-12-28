import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { isLocalWrite } from "@/app/lib/local-write";
import { parseMarkdownUpload } from "@/app/lib/markdown-portability";
import { IMPORT_LIMIT, type ImportPreview } from "@/app/lib/portability-format";
import { getService } from "@/app/lib/service";
import { EDGE_PHI } from "@/src/engine/types";
import { exportMarkdown } from "@/src/storage/markdown";
import { parseExport, parseJsonl, toJsonlLines } from "@/src/storage/portability";

export const dynamic = "force-dynamic";

const noCache = { "Cache-Control": "no-store" };
const contentTypes = {
  json: "application/json",
  jsonl: "application/x-ndjson; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

export function GET(request: Request) {
  const format = new URL(request.url).searchParams.get("format") ?? "json";
  if (format !== "json" && format !== "jsonl" && format !== "md") {
    return NextResponse.json({ error: "Choose JSON, JSONL, or Markdown." }, { status: 400 });
  }

  const service = getService();
  let body: string;
  if (format === "md") {
    body = exportMarkdown(service.allNodesAsNodes()).markdown;
  } else {
    const document = service.exportStore();
    body = format === "jsonl" ? toJsonlLines(document).join("\n") + "\n" : JSON.stringify(document, null, 2);
  }
  return new Response(body, {
    headers: {
      ...noCache,
      "Content-Type": contentTypes[format],
      "Content-Disposition": `attachment; filename="cortexdb-export.${format}"`,
    },
  });
}

async function readUpload(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > IMPORT_LIMIT) {
        await reader.cancel();
        return null;
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  if (!isLocalWrite(request, "application/octet-stream")) {
    return NextResponse.json({ error: "Expected a same-origin file upload." }, { status: 415 });
  }
  const format = new URL(request.url).searchParams.get("format");
  if (format !== "json" && format !== "jsonl" && format !== "md") {
    return NextResponse.json({ error: "Choose JSON, JSONL, or Markdown." }, { status: 400 });
  }

  let document: ReturnType<typeof parseExport>;
  let fileHash: string;
  let warnings: string[] = [];
  try {
    const upload = await readUpload(request);
    if (upload === null) {
      return NextResponse.json({ error: "Inspector imports are limited to 8 MiB. Use db-import or md-import for larger files." }, { status: 413 });
    }
    fileHash = createHash("sha256").update(upload).digest("hex");
    if (format === "md") {
      ({ document, warnings } = parseMarkdownUpload(upload, fileHash));
    } else {
      document = format === "jsonl" ? parseJsonl(upload) : parseExport(JSON.parse(upload));
    }
    for (const node of document.nodes) {
      const { id, is_guardrail, alpha, validation_count } = node;
      const dates = [node.valid_from, node.recorded_at, node.last_activated_at, ...(node.valid_to === null ? [] : [node.valid_to]), ...(node.invalidated_at === null ? [] : [node.invalidated_at])];
      if (dates.some((date) => typeof date !== "string" || !Number.isFinite(Date.parse(date))) ||
          typeof is_guardrail !== "boolean" || !Number.isFinite(alpha) || !Number.isSafeInteger(validation_count) ||
          [node.source_authority, node.session_id, node.topic, node.memory_type].some((value) => typeof value !== "string")) {
        throw new Error(`Invalid metadata for memory ${id}.`);
      }
    }
    const keys = new Set<string>();
    for (const edge of document.edges) {
      const key = JSON.stringify([edge.from, edge.to, edge.kind]);
      if (!Object.hasOwn(EDGE_PHI, edge.kind) || !Number.isFinite(edge.weight) ||
          !Number.isSafeInteger(edge.coactivation_count) || edge.coactivation_count < 0 || keys.has(key)) {
        throw new Error("Invalid or duplicate graph relationship.");
      }
      keys.add(key);
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid export file." }, { status: 400 });
  }

  const confirm = request.headers.get("x-cortexdb-import-preview");
  const service = getService();
  const { db } = service.store;
  const processImport = db.transaction(() => {
    const reserved = new Set<string>();
    const nodes = document.nodes.filter(({ id }) => {
      if (!service.store.hasAllocatedId(id)) return true;
      reserved.add(id);
      return false;
    });
    // Merge only edges whose endpoints were both imported. IDs from an unrelated database can
    // coincide with local IDs, and an imported edge must never change the meaning of a local fact.
    const edges = document.edges.filter(({ from, to }) => !reserved.has(from) && !reserved.has(to));
    const receipt = createHash("sha256").update(JSON.stringify([format, fileHash, [...reserved]])).digest("hex");
    const preview: ImportPreview = {
      nodes: nodes.length,
      skippedNodes: reserved.size,
      edges: edges.length,
      skippedEdges: document.edges.length - edges.length,
      guardrails: nodes.filter(({ is_guardrail }) => is_guardrail).length,
      warnings: warnings.slice(0, 20),
      warningCount: warnings.length,
      receipt,
    };
    if (confirm === null) return NextResponse.json(preview, { headers: noCache });
    if (confirm !== receipt) {
      return NextResponse.json({ error: "The import plan changed. Preview the file again." }, { status: 409 });
    }
    const report = service.withPinnedClock(Date.now(), () => service.importStore({ ...document, nodes, edges }));
    return NextResponse.json({ inserted: report.inserted, skipped: preview.skippedNodes, edges: report.edges, skippedEdges: preview.skippedEdges }, { headers: noCache });
  });

  try {
    return confirm === null ? processImport.deferred() : processImport.immediate();
  } catch {
    return NextResponse.json({ error: "The database could not process the import. Changes were rolled back." }, { status: 500 });
  }
}
