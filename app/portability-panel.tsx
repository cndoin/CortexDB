"use client";

import { useRef, useState } from "react";
import { ArrowUpRight, Download, FileText } from "lucide-react";
import type { Locale } from "./i18n";
import { useInspectorAccess } from "./inspector-access";
import { IMPORT_LIMIT, type ImportPreview } from "./lib/portability-format";

interface ImportResult {
  inserted: number;
  skipped: number;
  edges: number;
  skippedEdges: number;
}

const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function validPreview(data: unknown): data is ImportPreview {
  if (!data || typeof data !== "object") return false;
  const plan = data as ImportPreview;
  return typeof plan.receipt === "string" && /^[a-f0-9]{64}$/.test(plan.receipt) &&
    [plan.nodes, plan.edges, plan.skippedNodes, plan.skippedEdges, plan.guardrails, plan.warningCount].every(count) &&
    plan.guardrails <= plan.nodes && Array.isArray(plan.warnings) && plan.warnings.every(item => typeof item === "string") &&
    plan.warnings.length === Math.min(plan.warningCount, 20);
}

function matchesPlan(data: unknown, plan: ImportPreview): data is ImportResult {
  if (!data || typeof data !== "object") return false;
  const result = data as ImportResult;
  return result.inserted === plan.nodes && result.edges === plan.edges &&
    result.skipped === plan.skippedNodes && result.skippedEdges === plan.skippedEdges;
}

export default function PortabilityPanel({ locale, onImported }: { locale: Locale; onImported: () => void }) {
  const zh = locale === "zh";
  const { canWrite, notice } = useInspectorAccess(zh);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [report, setReport] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  function choose(next: File | null) {
    setPreview(null);
    setReport(null);
    const problem = next && (!/\.(jsonl?|md|markdown)$/i.test(next.name)
      ? (zh ? "请选择 JSON、JSONL 或 Markdown 文件。加密迁移文件请在 Studio 中打开。" : "Choose JSON, JSONL or Markdown. Open encrypted transfer files in Studio.")
      : !next.size ? (zh ? "文件为空，请重新选择。" : "This file is empty. Choose another file.")
      : next.size > IMPORT_LIMIT ? (zh ? "文件超过 8 MiB。" : "File exceeds 8 MiB.") : null);
    setFile(problem ? null : next);
    setError(problem);
  }

  async function submit(confirm: boolean) {
    if (!file || busy || (confirm && (!canWrite || !preview?.nodes))) return;
    const extension = file.name.toLowerCase().split(".").at(-1);
    const format = extension === "md" || extension === "markdown" ? "md" : extension === "jsonl" ? "jsonl" : "json";
    setBusy(true);
    setError(null);
    setReport(null);
    const plan = confirm ? preview : null;
    setPreview(null);
    try {
      const response = await fetch(`/api/portability?format=${format}`, {
        method: "POST",
        redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: {
          "Content-Type": "application/octet-stream",
          ...(plan ? { "X-CortexDB-Import-Preview": plan.receipt } : {}),
        },
        body: file,
      });
      const result: unknown = await response.json();
      if (!response.ok) {
        if (response.status === 409) {
          setError(zh ? "记忆库已变化，请重新预览后再导入。" : "The import plan changed. Preview the file again.");
          return;
        }
        if (result && typeof result === "object" && "error" in result && typeof result.error === "string") {
          setError(result.error);
          return;
        }
        throw new Error();
      }
      if (plan) {
        if (!matchesPlan(result, plan)) throw new Error();
        setReport(result);
        onImported();
      } else {
        if (!validPreview(result)) throw new Error();
        setPreview(result);
      }
    } catch {
      if (plan) onImported();
      setError(plan
        ? (zh ? "未能核实导入结果。请检查记忆库并重新预览，避免重复导入。" : "Import outcome unknown. Check the library and preview again before retrying.")
        : (zh ? "未取得有效的导入预览，请重试。" : "Could not verify the import preview. Try again."));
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
          ? "JSON 和 JSONL 保存记忆、时间和图关系。Markdown 便于阅读和编辑，只保留部分字段。所有下载均为明文。"
          : "JSON and JSONL preserve memories, timestamps and relationships. Markdown carries fewer fields for easier reading and editing. All downloads are plaintext."}</p>
        <div className="ix-export-formats">
          {["JSON", "JSONL", "Markdown"].map(format => <a key={format} className={button}
            href={"/api/portability?format=" + (format === "Markdown" ? "md" : format.toLowerCase())} download>
            <FileText size={17} aria-hidden="true"/>{zh ? "下载 " : "Download "}{format}<Download size={16} aria-hidden="true"/>
          </a>)}
        </div>
        <a className="ix-studio-link" href="/studio">{zh ? "换设备或迁移对话历史？前往 Studio 的加密迁移" : "Move devices or chat history with encrypted transfer in Studio"} <ArrowUpRight size={15} aria-hidden="true"/></a>
      </div>
      <div className="rounded-lg border border-line bg-panel p-5 space-y-3">
        <h2 className="font-semibold">{zh ? "导入记忆库" : "Import memory store"}</h2>
        {notice}
        <p className="text-sm text-muted">{zh
          ? "选择 JSON、JSONL 或 Markdown 文件，最大 8 MiB。已用过的记忆 ID 及其关系会被跳过。"
          : "Choose a JSON, JSONL or Markdown file up to 8 MiB. Previously allocated memory IDs and their relationships are skipped."}</p>
        <input ref={input} type="file" aria-label={zh ? "选择导入文件" : "Choose import file"}
          accept=".json,.jsonl,.md,.markdown" disabled={busy}
          className="block max-w-full rounded text-sm file:mr-3 file:rounded file:border file:border-line file:bg-panel file:px-3 file:py-2 file:text-text"
          onChange={event => choose(event.currentTarget.files?.[0] ?? null)} />
        {file && <p className="ix-file-meta">{file.name} · {file.size < 1024 ? file.size + " B" :
          new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(file.size / 1024) + " KiB"}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button} disabled={!file || busy} onClick={() => void submit(false)}>
            {zh ? "预览导入" : "Preview import"}
          </button>
          <button type="button" className={button + " ix-action"} disabled={!canWrite || !preview?.nodes || busy} onClick={() => void submit(true)}>
            {zh ? "确认导入" : "Confirm import"}
          </button>
          {(file || error) && <button type="button" className={button} disabled={busy} onClick={() => {
            choose(null);
            if (input.current) { input.current.value = ""; input.current.focus(); }
          }}>{zh ? "清除文件" : "Clear file"}</button>}
        </div>
        {busy && <p role="status" className="text-sm text-muted">{zh ? "处理中…" : "Working…"}</p>}
        {preview && <div data-testid="import-preview" role="status" className="rounded border border-line p-3 text-sm">
          <p>{zh
            ? `将新增 ${preview.nodes} 条记忆、${preview.edges} 条关系，跳过 ${preview.skippedNodes} 条记忆、${preview.skippedEdges} 条关系。`
            : `Add ${preview.nodes} memories and ${preview.edges} relationships. Skip ${preview.skippedNodes} memories and ${preview.skippedEdges} relationships.`}</p>
          {!preview.nodes && <p>{zh ? "没有可新增的记忆，请选择其他文件。" : "Nothing new to import. Choose another file."}</p>}
          {preview.guardrails > 0 && <p>{zh
            ? `新增记忆中含 ${preview.guardrails} 条策略规则。`
            : `The new memories include ${preview.guardrails} guardrail rule(s).`}</p>}
          {!!preview.warningCount && <details>
            <summary>{zh
              ? `解析提示（显示 ${preview.warnings.length} / ${preview.warningCount} 条）`
              : `Parser warnings (${preview.warnings.length} of ${preview.warningCount} shown)`}</summary>
            <ul className="list-disc pl-5">
              {preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
            </ul>
          </details>}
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
