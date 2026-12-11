"use client";

import { useState } from "react";
import type { Locale } from "./i18n";
import { IMPORT_LIMIT, type ImportPreview } from "./lib/portability-format";

interface ImportResult {
  inserted: number;
  skipped: number;
  edges: number;
  skippedEdges: number;
}

export default function PortabilityPanel({ locale, onImported }: { locale: Locale; onImported: () => void }) {
  const zh = locale === "zh";
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [report, setReport] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const format = file?.name.toLowerCase().endsWith(".jsonl") ? "jsonl" : "json";

  async function submit(confirm: boolean) {
    if (!file || (confirm && !preview)) return;
    setBusy(true);
    setError(null);
    setReport(null);
    const receipt = confirm ? preview?.receipt : undefined;
    setPreview(null);
    try {
      const response = await fetch(`/api/portability?format=${format}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          ...(receipt ? { "X-CortexDB-Import-Preview": receipt } : {}),
        },
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (confirm) {
        setReport(result as ImportResult);
        onImported();
      } else {
        setPreview(result as ImportPreview);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  const button = "inline-flex rounded border border-line px-3 py-2 text-sm text-text hover:bg-panel disabled:opacity-50";
  return (
    <section data-testid="portability-panel" className="grid gap-5 lg:grid-cols-2">
      <div className="rounded-lg border border-line bg-panel p-5 space-y-3">
        <h2 className="font-semibold">{zh ? "导出记忆库" : "Export memory store"}</h2>
        <p className="text-sm text-muted">{zh
          ? "文件以明文保存记忆、时间和图关系。提交历史和向量缓存不随文件导出。"
          : "Files contain readable memories, timestamps and relationships. Commit history and cached embeddings are omitted."}</p>
        <div className="flex flex-wrap gap-2">
          <a className={button} href="/api/portability?format=json" download>{zh ? "下载 JSON" : "Download JSON"}</a>
          <a className={button} href="/api/portability?format=jsonl" download>{zh ? "下载 JSONL" : "Download JSONL"}</a>
        </div>
      </div>
      <div className="rounded-lg border border-line bg-panel p-5 space-y-3">
        <h2 className="font-semibold">{zh ? "导入记忆库" : "Import memory store"}</h2>
        <p className="text-sm text-muted">{zh
          ? "选择 CortexDB 导出的 JSON 或 JSONL，最大 8 MiB。遇到已用过的 ID 时，跳过该记忆及它在文件中的关系。更大的文件请使用 db-import。"
          : "Choose a CortexDB JSON or JSONL export up to 8 MiB. An already allocated ID skips that memory and its relationships. Use db-import for larger files."}</p>
        <input type="file" aria-label={zh ? "选择导入文件" : "Choose import file"}
          accept=".json,.jsonl" disabled={busy}
          className="block max-w-full rounded text-sm file:mr-3 file:rounded file:border file:border-line file:bg-panel file:px-3 file:py-2 file:text-text"
          onChange={(event) => {
            const next = event.currentTarget.files?.[0] ?? null;
            setPreview(null);
            setReport(null);
            setFile(next && next.size <= IMPORT_LIMIT ? next : null);
            setError(next && next.size > IMPORT_LIMIT ? (zh ? "文件超过 8 MiB。" : "File exceeds 8 MiB.") : null);
          }} />
        <div className="flex flex-wrap gap-2">
          <button className={button} disabled={!file || busy} onClick={() => void submit(false)}>
            {zh ? "预览导入" : "Preview import"}
          </button>
          <button className={button} disabled={!preview?.nodes || busy} onClick={() => void submit(true)}>
            {zh ? "确认导入" : "Confirm import"}
          </button>
        </div>
        {busy && <p role="status" className="text-sm text-muted">{zh ? "处理中…" : "Working…"}</p>}
        {preview && <div data-testid="import-preview" role="status" className="rounded border border-line p-3 text-sm">
          <p>{zh
            ? `将新增 ${preview.nodes} 条记忆、${preview.edges} 条关系，跳过 ${preview.skippedNodes} 条记忆、${preview.skippedEdges} 条关系。`
            : `Add ${preview.nodes} memories and ${preview.edges} relationships. Skip ${preview.skippedNodes} memories and ${preview.skippedEdges} relationships.`}</p>
          {preview.guardrails > 0 && <p>{zh
            ? `新增记忆中含 ${preview.guardrails} 条策略规则。`
            : `The new memories include ${preview.guardrails} guardrail rule(s).`}</p>}
        </div>}
        {report && <p data-testid="import-result" role="status" className="text-sm">
          {zh
            ? `已导入 ${report.inserted} 条记忆、${report.edges} 条关系，跳过 ${report.skipped} 条记忆、${report.skippedEdges} 条关系。`
            : `Imported ${report.inserted} memories and ${report.edges} relationships. Skipped ${report.skipped} memories and ${report.skippedEdges} relationships.`}
        </p>}
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      </div>
    </section>
  );
}
