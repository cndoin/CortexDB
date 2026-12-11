import type { Locale } from "./i18n";

export interface TokenUsage {
  compilations: number;
  tokens: number;
  budget: number;
  omitted: number;
  byBlock: Record<string, number>;
}

export const emptyTokenUsage: TokenUsage = { compilations: 0, tokens: 0, budget: 0, omitted: 0, byBlock: {} };

export default function TokenUsagePanel({ locale, usage, onReset }: { locale: Locale; usage: TokenUsage; onReset: () => void }) {
  const zh = locale === "zh";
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
        ? "汇总当前页面中成功编译的上下文。Token 数为估算值，刷新页面会清零。"
        : "Totals cover successful context compilations from this page. Token counts are estimates and reset when the page reloads."}</p>
      <dl className="grid grid-cols-2 gap-3 md:grid-cols-4">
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
      <button disabled={usage.compilations === 0} onClick={onReset} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-50">
        {zh ? "清空统计" : "Reset usage"}
      </button>
    </section>
  );
}
