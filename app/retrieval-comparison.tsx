"use client";

import { Columns2 } from "lucide-react";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Locale } from "./i18n";
import { COMPARISON_MODES, validRetrievalComparison, type ComparisonMode, type ComparisonResult } from "./lib/retrieval-comparison";

const labels = {
  en: {
    heading: "Compare retrieval", query: "Query", left: "First mode", right: "Second mode",
    run: "Compare", running: "Comparing…", shared: "Shared results", time: "Retrieval time",
    empty: "No matching memories", error: "Could not compare retrieval. Try again.",
    modes: { blended: "Blended", routed: "Routed", lexical: "Lexical", graph: "Graph", semantic: "Semantic", hybrid: "Hybrid" },
  },
  zh: {
    heading: "检索算法对比", query: "查询内容", left: "第一种算法", right: "第二种算法",
    run: "开始对比", running: "对比中…", shared: "共同命中", time: "检索耗时",
    empty: "无匹配记忆", error: "对比失败，请重试。",
    modes: { blended: "混合种子", routed: "自适应路由", lexical: "词法", graph: "图检索", semantic: "语义", hybrid: "混合检索" },
  },
};

const field = "min-h-11 w-full rounded border border-line bg-panel px-3 py-2 text-sm text-text";

export default function RetrievalComparison({ locale }: { locale: Locale }) {
  const t = labels[locale];
  const [query, setQuery] = useState("");
  const [left, setLeft] = useState<ComparisonMode>("blended");
  const [right, setRight] = useState<ComparisonMode>("routed");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<ComparisonResult | null>(null);

  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  function clearComparison() {
    active.current?.abort();
    active.current = null;
    setResult(null);
    setFailed(false);
    setBusy(false);
  }
  async function compare(event: FormEvent) {
    event.preventDefault();
    if (active.current || !query.trim() || left === right) return;
    const controller = new AbortController();
    active.current = controller;
    const draft = { query: query.trim(), left, right };
    setBusy(true);
    setFailed(false);
    setResult(null);
    try {
      const response = await fetch("/api/compare-retrieval", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(draft), signal: controller.signal, cache: "no-store",
      });
      if (!response.ok) throw new Error("Comparison request failed");
      const data: unknown = await response.json();
      if (!validRetrievalComparison(data, draft.query, draft.left, draft.right)) throw new Error("Invalid comparison");
      if (active.current === controller && !controller.signal.aborted) setResult(data);
    } catch {
      if (active.current === controller && !controller.signal.aborted) setFailed(true);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }

  return (
    <section className="mx-auto max-w-6xl space-y-4">
      <h2 className="ix-form-title"><Columns2 aria-hidden="true"/>{t.heading}</h2>
      <form onSubmit={compare} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_1fr_1fr_auto]">
        <label className="space-y-1 text-xs text-muted">
          <span>{t.query}</span>
          <input className={field} maxLength={2_000} value={query} onChange={(event) => { clearComparison(); setQuery(event.target.value); }} />
        </label>
        <label className="space-y-1 text-xs text-muted">
          <span>{t.left}</span>
          <select className={field} value={left} onChange={(event) => { clearComparison(); setLeft(event.target.value as ComparisonMode); }}>
            {COMPARISON_MODES.map((mode) => <option key={mode} value={mode} disabled={mode === right}>{t.modes[mode]}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-xs text-muted">
          <span>{t.right}</span>
          <select className={field} value={right} onChange={(event) => { clearComparison(); setRight(event.target.value as ComparisonMode); }}>
            {COMPARISON_MODES.map((mode) => <option key={mode} value={mode} disabled={mode === left}>{t.modes[mode]}</option>)}
          </select>
        </label>
        <button
          type="submit"
          className="min-h-11 self-end rounded border border-line bg-panel px-4 py-2 text-sm text-text hover:border-blue-500 disabled:opacity-50"
          disabled={busy || !query.trim() || left === right}
        >{busy ? t.running : t.run}</button>
      </form>
      {failed ? <p role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-sm font-medium text-text">{t.error}</p> : null}
      {result ? (
        <div className="space-y-3" aria-live="polite" data-testid="retrieval-comparison-result">
          <p className="break-words text-sm text-muted">{t.query}: <strong className="text-text">{result.query}</strong> · {new Date(result.asOf).toLocaleString(locale)}</p>
          <p className="text-sm text-muted">{t.shared} <strong className="text-text">{result.shared}</strong></p>
          <div className="grid gap-3 lg:grid-cols-2">
            {result.runs.map((run) => (
              <article key={run.retrieval_mode} data-testid={`comparison-${run.retrieval_mode}`} className="min-w-0 rounded border border-line bg-panel p-3">
                <h2 className="text-sm font-semibold text-text">{t.modes[run.retrieval_mode]}</h2>
                <p className="mt-1 text-xs text-muted">{t.time} {run.took_ms.toFixed(2)} ms · {run.answerability.verdict}</p>
                {run.route?.execution?.length ? (
                  <ul className="my-2 flex flex-wrap gap-2 text-xs text-muted">
                    {run.route.execution.map((path) => <li key={path.path}>{path.path} · {path.status} · {path.candidates}</li>)}
                  </ul>
                ) : null}
                {run.ranked.length ? (
                  <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm text-text">
                    {run.ranked.map((item) => <li key={item.id} className="break-words">{item.content}</li>)}
                  </ol>
                ) : <p className="mt-3 text-sm text-muted">{t.empty}</p>}
              </article>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
