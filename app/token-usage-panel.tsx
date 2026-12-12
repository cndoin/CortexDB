"use client";

import { useEffect, useState } from "react";
import type { Locale } from "./i18n";
import type { TokenUsage } from "./lib/token-usage";

const emptyUsage: TokenUsage = { compilations: 0, tokens: 0, budget: 0, omitted: 0, byBlock: {} };

export default function TokenUsagePanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [usage, setUsage] = useState(emptyUsage);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const result = await fetch("/api/token-usage", { cache: "no-store", signal: controller.signal });
        if (!result.ok) throw new Error("Could not load token counts");
        setUsage(await result.json());
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setBusy(false);
      }
    })();
    return () => controller.abort();
  }, []);

  async function reset() {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/token-usage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!response.ok) throw new Error("Could not reset token counts");
      setUsage(emptyUsage);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const format = new Intl.NumberFormat(locale);
  const metrics = [
    [zh ? "成功编译" : "Successful compilations", usage.compilations],
    [zh ? "上下文 Token 估算" : "Estimated context tokens", usage.tokens],
    [zh ? "总 Token 预算" : "Total token budget", usage.budget],
    [zh ? "省略的条目" : "Omitted items", usage.omitted],
  ] as const;
  return (
    <section data-testid="token-usage-panel" className="rounded-lg border border-line bg-panel p-5 space-y-4">
      <h2 className="font-semibold">{zh ? "上下文 Token 统计" : "Context token usage"}</h2>
      <p className="text-sm text-muted">{zh
        ? "汇总当前数据库的 Inspector 上下文编译。估算用量保存在本地，重启后仍可查看。"
        : "Estimated token counts from Inspector context compilations are saved in this database and persist across restarts."}</p>
      {error && <p role="alert" className="text-sm text-red-500">{zh ? "读取或清空统计失败。" : "Could not load or clear token usage."}</p>}
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" aria-busy={busy}>
        {metrics.map(([label, count]) => <div key={label} className="rounded border border-line p-3">
          <dt className="text-sm text-muted">{label}</dt>
          <dd className="text-xl font-semibold tabular-nums">{format.format(count)}</dd>
        </div>)}
      </dl>
      {usage.compilations > 0 && <>
        <h3 className="text-sm font-semibold">{zh ? "按上下文区块" : "By context block"}</h3>
        <dl className="grid gap-1 text-sm">
          {Object.entries(usage.byBlock).map(([kind, tokens]) => <div key={kind} className="flex max-w-xs justify-between gap-2">
            <dt>{kind}</dt><dd className="tabular-nums">{format.format(tokens)}</dd>
          </div>)}
        </dl>
      </>}
      <button disabled={busy || usage.compilations === 0} onClick={() => void reset()} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-50">
        {zh ? "清空统计" : "Reset usage"}
      </button>
    </section>
  );
}
