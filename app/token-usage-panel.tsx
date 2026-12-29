"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "./i18n";
import { useInspectorAccess } from "./inspector-access";
import type { TokenUsage } from "./lib/token-usage";

function validUsage(value: unknown): value is TokenUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as TokenUsage;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return [usage.compilations, usage.tokens, usage.budget, usage.omitted, usage.incomplete, usage.estimatedTokens, usage.tokenizerTokens, usage.unclassifiedTokens].every(count) &&
    !!usage.byBlock && typeof usage.byBlock === "object" && !Array.isArray(usage.byBlock) &&
    Object.values(usage.byBlock).every(count) && usage.incomplete <= usage.compilations &&
    usage.estimatedTokens <= usage.tokens && usage.tokenizerTokens <= usage.tokens - usage.estimatedTokens &&
    usage.unclassifiedTokens === usage.tokens - usage.estimatedTokens - usage.tokenizerTokens;
}

export default function TokenUsagePanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const { canWrite, notice } = useInspectorAccess(zh);
  const [usage, setUsage] = useState<TokenUsage | null>(null);
  const [busy, setBusy] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const resetButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const attempt = ++sequence.current;
    setBusy(true);
    setConfirmReset(false);
    setUsage(null);
    setError(false);
    try {
      const timeout = AbortSignal.timeout(30_000);
      const result = await fetch("/api/token-usage", { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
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

  useEffect(() => { if (confirmReset) cancelButton.current?.focus(); }, [confirmReset]);

  async function reset() {
    if (!canWrite || busy || !usage || !confirmReset) return;
    setConfirmReset(false);
    setBusy(true);
    setResetting(true);
    setUsage(null);
    setError(false);
    try {
      const response = await fetch("/api/token-usage", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json" },
      });
      if (response.status !== 204) throw new Error("Could not verify token reset");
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
  const blocks = Object.entries(usage?.byBlock ?? {}).sort(([,a],[,b]) => b - a);
  const largest = Math.max(1, blocks[0]?.[1] ?? 0);
  const metrics = usage ? [
    [zh ? "完成编译请求" : "Completed compilations", usage.compilations],
    [zh ? "约束或预算不完整（新版本起）" : "Incomplete (since upgrade)", usage.incomplete],
    [zh ? "上下文 Token 用量" : "Context tokens", usage.tokens],
    [zh ? "总 Token 预算" : "Total token budget", usage.budget],
    [zh ? "省略的条目" : "Omitted items", usage.omitted],
  ] as const : [];
  return (
    <section data-testid="token-usage-panel" className="rounded-lg border border-line bg-panel p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{zh ? "上下文 Token 统计" : "Context token usage"}</h2>
        <button type="button" disabled={busy} onClick={() => void load()} className="min-h-11 rounded border border-line px-3 py-2 text-sm disabled:opacity-50">{zh ? "刷新统计" : "Refresh usage"}</button>
      </div>
      <p className="text-sm text-muted">{zh
        ? "当前数据库的 Inspector 编译用量会保存在本地。新版本区分分词器与估算计数，旧数据不强行分类。"
        : "Inspector compilation totals persist in this database. New counts distinguish tokenizer from estimates; older totals stay unclassified."}</p>
      {notice}
      {error && <p role="alert" className="text-sm text-red-500">{zh ? "读取或清空统计失败，当前统计未知，请刷新。" : "Could not load or clear token usage. Current counts are unknown; refresh to retry."}</p>}
      {busy && !usage && <p role="status" className="text-sm text-muted">{resetting ? (zh ? "正在清空并重新读取统计…" : "Resetting and reading token usage…") : (zh ? "正在读取统计…" : "Loading token usage…")}</p>}
      {usage && <dl className="ix-token-metrics grid min-w-0 grid-cols-2 gap-3" aria-busy={busy}>
        {metrics.map(([label, count]) => <div key={label} className="min-w-0 rounded border border-line p-3">
          <dt className="text-sm text-muted">{label}</dt>
          <dd className="break-all text-xl font-semibold tabular-nums">{format.format(count)}</dd>
        </div>)}
      </dl>}
      {usage && !usage.compilations && <p className="ix-empty" role="status">{zh ? "暂无记录。编译上下文后，在这里查看累计用量。" : "No usage yet. Compile a context to see totals here."}</p>}
      {usage && usage.compilations > 0 && <>
        <h3 className="text-sm font-semibold">{zh?"计数来源":"Counting method"}</h3>
        <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {[[zh?"分词器 Token":"Tokenizer tokens",usage.tokenizerTokens],[zh?"估算 Token":"Estimated tokens",usage.estimatedTokens],[zh?"旧版未分类 Token":"Unclassified legacy tokens",usage.unclassifiedTokens]].map(([label,n])=><div className="min-w-0 rounded border border-line p-3" key={String(label)}><dt className="text-sm text-muted">{label}</dt><dd className="break-words text-lg font-semibold tabular-nums">{format.format(Number(n))}</dd></div>)}
        </dl>
        <h3 className="text-sm font-semibold">{zh ? "按上下文区块" : "By context block"}</h3>
        {!blocks.length && <p className="text-sm text-muted">{zh ? "暂无区块明细。" : "No block breakdown recorded."}</p>}
        <dl className="ix-token-blocks text-sm">
          {blocks.map(([kind, tokens]) => <div key={kind}>
            <dt className="min-w-0 break-all">{kind}</dt>
            <dd><span aria-hidden="true"><i style={{ width: (tokens/largest*100) + "%" }} /></span>{format.format(tokens)}</dd>
          </div>)}
        </dl>
      </>}
      <div className="space-y-2 border-t border-line pt-3">
        <button ref={resetButton} type="button" aria-expanded={confirmReset} aria-controls={confirmReset ? "reset-token-confirmation" : undefined}
          disabled={!canWrite || busy || !usage || usage.compilations === 0} onClick={() => setConfirmReset(value => !value)} className="min-h-11 rounded border border-line px-3 py-2 text-sm disabled:opacity-50">
          {zh ? "清空统计" : "Reset usage"}
        </button>
        {confirmReset && <div id="reset-token-confirmation" className="space-y-2 rounded border border-line bg-ink p-3"
          onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setConfirmReset(false); resetButton.current?.focus(); } }}>
          <p className="text-sm leading-relaxed text-text">{zh ? "清空本数据库累计的上下文用量统计？此操作不可恢复，但不会删除记忆或关系。" : "Reset the accumulated context usage counts for this database? This cannot be undone, but memories and relationships will not be deleted."}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" ref={cancelButton} className="min-h-11 rounded border border-line bg-panel px-3 py-2 text-sm" onClick={() => { setConfirmReset(false); resetButton.current?.focus(); }}>{zh ? "取消" : "Cancel"}</button>
            <button type="button" className="min-h-11 rounded border border-line px-3 py-2 text-sm font-semibold text-text" onClick={() => void reset()}>{zh ? "确认清空统计" : "Confirm reset usage"}</button>
          </div>
        </div>}
      </div>
    </section>
  );
}
