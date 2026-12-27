"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "./i18n";
import type { TokenUsage } from "./lib/token-usage";

function validUsage(value: unknown): value is TokenUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as Partial<TokenUsage>;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return [usage.compilations, usage.tokens, usage.budget, usage.omitted].every(count) &&
    !!usage.byBlock && typeof usage.byBlock === "object" && !Array.isArray(usage.byBlock) &&
    Object.values(usage.byBlock).every(count);
}

export default function TokenUsagePanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [usage, setUsage] = useState<TokenUsage | null>(null);
  const [busy, setBusy] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState(false);
  const sequence = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const attempt = ++sequence.current;
    setBusy(true);
    setUsage(null);
    setError(false);
    try {
      const result = await fetch("/api/token-usage", { cache: "no-store", signal });
      if (!result.ok) throw new Error("Could not load token counts");
      const data: unknown = await result.json();
      if (!validUsage(data)) throw new Error("Invalid token usage");
      if (!signal?.aborted && attempt === sequence.current) setUsage(data);
    } catch {
      if (!signal?.aborted && attempt === sequence.current) setError(true);
    } finally {
      if (!signal?.aborted && attempt === sequence.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => { controller.abort(); sequence.current++; };
  }, [load]);

  async function reset() {
    if (busy || !usage) return;
    setBusy(true);
    setResetting(true);
    setUsage(null);
    setError(false);
    try {
      const response = await fetch("/api/token-usage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!response.ok) throw new Error("Could not reset token counts");
      await load();
    } catch {
      setUsage(null);
      setError(true);
    } finally {
      setBusy(false);
      setResetting(false);
    }
  }
  const format = new Intl.NumberFormat(locale);
  const metrics = usage ? [
    [zh ? "成功编译" : "Successful compilations", usage.compilations],
    [zh ? "上下文 Token 用量" : "Context tokens", usage.tokens],
    [zh ? "总 Token 预算" : "Total token budget", usage.budget],
    [zh ? "省略的条目" : "Omitted items", usage.omitted],
  ] as const : [];
  return (
    <section data-testid="token-usage-panel" className="rounded-lg border border-line bg-panel p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{zh ? "上下文 Token 统计" : "Context token usage"}</h2>
        <button type="button" disabled={busy} onClick={() => void load()} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-50">{zh ? "刷新统计" : "Refresh usage"}</button>
      </div>
      <p className="text-sm text-muted">{zh
        ? "当前数据库的 Inspector 编译用量会保存在本地。未配置分词器时计入估算值。"
        : "Inspector compilation totals persist in this database. Runs without a configured tokenizer contribute estimated counts."}</p>
      {error && <p role="alert" className="text-sm text-red-500">{zh ? "读取或清空统计失败，当前统计未知，请刷新。" : "Could not load or clear token usage. Current counts are unknown; refresh to retry."}</p>}
      {busy && !usage && <p role="status" className="text-sm text-muted">{resetting ? (zh ? "正在清空并重新读取统计…" : "Resetting and reading token usage…") : (zh ? "正在读取统计…" : "Loading token usage…")}</p>}
      {usage && <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-busy={busy}>
        {metrics.map(([label, count]) => <div key={label} className="rounded border border-line p-3">
          <dt className="text-sm text-muted">{label}</dt>
          <dd className="text-xl font-semibold tabular-nums">{format.format(count)}</dd>
        </div>)}
      </dl>}
      {usage && usage.compilations > 0 && <>
        <h3 className="text-sm font-semibold">{zh ? "按上下文区块" : "By context block"}</h3>
        <dl className="grid gap-1 text-sm">
          {Object.entries(usage.byBlock).map(([kind, tokens]) => <div key={kind} className="flex max-w-xs justify-between gap-2">
            <dt>{kind}</dt><dd className="tabular-nums">{format.format(tokens)}</dd>
          </div>)}
        </dl>
      </>}
      <button disabled={busy || !usage || usage.compilations === 0} onClick={() => void reset()} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-50">
        {zh ? "清空统计" : "Reset usage"}
      </button>
    </section>
  );
}
