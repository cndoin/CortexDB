"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CircleDot } from "lucide-react";
import type { Locale } from "./i18n";

interface BenchKindEntry {
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  count: number;
}

interface BenchSystem {
  name: string;
  description: string;
  representation?: string;
  tier: "fair" | "unfiltered" | "ours";
  recall_at_5: number;
  recall_at_10: number;
  ndcg_at_10: number;
  mrr: number;
  stale_leakage_pct: number;
  stale_share_of_window_pct?: number;
  /** A rule taking the top rank on a non-guardrail query. Zero is the only acceptable value. */
  guardrail_hijack_rate_pct: number;
  mean_ms: number;
  p50_ms: number;
  p95_ms: number;
  p99_ms: number;
  by_kind: Record<string, BenchKindEntry>;
}

interface VerdictEntry {
  tier: "fair" | "unfiltered" | "all";
  metric: string;
  winner: string;
  margin_vs_next: number;
  outcome: "win" | "tie" | "loss";
  beats_all_baselines: boolean;
}

interface BenchPayload {
  available: boolean;
  message?: string;
  generated_at?: string;
  embedding_model?: string | null;
  corpus?: Record<string, unknown>;
  cutoffs?: { shallow: number; primary: number };
  systems?: BenchSystem[];
  verdict?: VerdictEntry[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Reject missing/partial numeric evidence instead of rendering NaN or a blank chart. */
function validReport(value: unknown): value is BenchPayload {
  if (!isRecord(value) || typeof value.available !== "boolean") return false;
  if (!value.available) return value.message === undefined || typeof value.message === "string";
  if (value.generated_at !== undefined && typeof value.generated_at !== "string") return false;
  if (value.embedding_model !== undefined && value.embedding_model !== null && typeof value.embedding_model !== "string") return false;
  if (!Array.isArray(value.systems) || value.systems.length === 0 ||
      !value.systems.every((system) => isRecord(system) && typeof system.name === "string" &&
        typeof system.description === "string" && ["fair", "ours", "unfiltered"].includes(String(system.tier)) &&
        ["recall_at_5", "recall_at_10", "ndcg_at_10", "mrr", "stale_leakage_pct",
          "guardrail_hijack_rate_pct", "p50_ms", "p99_ms"].every(key => finite(system[key])) &&
        (system.representation === undefined || typeof system.representation === "string") &&
        (system.stale_share_of_window_pct === undefined || finite(system.stale_share_of_window_pct)) &&
        isRecord(system.by_kind) && Object.values(system.by_kind).every(entry =>
          isRecord(entry) && finite(entry.recall_at_10) && finite(entry.count)))) return false;
  return value.verdict === undefined || (Array.isArray(value.verdict) && value.verdict.every(entry =>
    isRecord(entry) && ["fair", "unfiltered", "all"].includes(String(entry.tier)) &&
    typeof entry.metric === "string" && typeof entry.winner === "string" &&
    ["win", "tie", "loss"].includes(String(entry.outcome)) && finite(entry.margin_vs_next)));
}

export default function BenchmarkPanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [bench, setBench] = useState<BenchPayload | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const sequence = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    const attempt = ++sequence.current;
    setState("loading");
    setBench(null);
    try {
      const response = await fetch("/api/benchmark", { cache: "no-store", signal });
      if (!response.ok) throw new Error("Report unavailable");
      const data: unknown = await response.json();
      if (!validReport(data)) throw new Error("Invalid report");
      if (!signal?.aborted && attempt === sequence.current) {
        setBench(data);
        setState("ready");
      }
    } catch {
      if (!signal?.aborted && attempt === sequence.current) setState("error");
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => { controller.abort(); sequence.current++; };
  }, [refresh]);
  return (
          <section data-testid="benchmark-panel" className="mx-auto min-w-0 w-full max-w-5xl space-y-4">
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-text">{zh ? "已记录的基准报告" : "Recorded benchmark report"}</h2>
                <p className="mt-1 max-w-2xl text-xs text-muted">{zh ? "这是已归档的测量结果，不是当前数据库或设备的实时性能。" : "Archived measurements, not live performance for this database or device."}</p>
              </div>
              <button type="button" data-testid="benchmark-refresh" disabled={state === "loading"} onClick={() => void refresh()} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-50">{zh ? "刷新报告" : "Refresh report"}</button>
            </header>
            {state === "loading" ? (
              <p role="status" className="text-sm text-muted">{zh ? "正在加载报告…" : "Loading report…"}</p>
            ) : state === "error" ? (
              <p role="alert" data-testid="benchmark-error" className="rounded border border-line p-3 text-sm text-rose-500">{zh ? "无法读取有效的基准报告，请刷新重试。" : "Could not read a valid benchmark report. Refresh to retry."}</p>
            ) : !bench?.available ? (
              <div
                data-testid="benchmark-missing"
                className="rounded border border-amber-900/50 bg-amber-950/20 p-3 text-[11px] text-amber-400"
              >
                <p role="status">{bench?.message ?? (zh ? "没有可用的基准报告。" : "No benchmark report available.")}</p>
              </div>
            ) : (
              <>
                <div className="rounded border border-line bg-panel p-3 text-xs text-muted">
                  <p>{zh ? "记录时间" : "Recorded at"}: {bench.generated_at && Number.isFinite(Date.parse(bench.generated_at)) ? new Date(bench.generated_at).toLocaleString(locale) : (zh ? "未记录" : "Not recorded")}</p>
                  <p>{zh ? "实验范围" : "Corpus"}: {typeof bench.corpus?.facts === "number" ? bench.corpus.facts.toLocaleString(locale) : "—"} {zh ? "条事实" : "facts"} · {typeof bench.corpus?.queries === "number" ? bench.corpus.queries.toLocaleString(locale) : "—"} {zh ? "个查询" : "queries"}</p>
                  <p>{zh ? "记录的向量模型" : "Recorded embedding model"}: {typeof bench.embedding_model === "string" ? bench.embedding_model : (zh ? "未声明" : "Not declared")}</p>
                  <p className="mt-2">{zh ? "共享失效过滤不代表单变量实验。各系统的表示与排名策略可能不同。" : "Shared invalidation filters do not establish a single-variable ablation. Systems may differ in representation and ranking policy."}</p>
                  <p className="mt-2">{zh ? "已标注陈旧泄漏率：进入结果的已标注陈旧事实占该查询的陈旧标注总数的比例。陈旧结果占比：返回窗口中已标注陈旧结果的比例。两项均取查询平均。" : "Labelled stale leak: returned labelled stale facts divided by all stale labels for that query. Labelled stale share: stale-labelled hits divided by returned window size. Both are averaged across queries."}</p>
                </div>
                <p className="text-xs text-muted sm:hidden">{zh ? "指标表可左右滚动，聚焦后也可使用方向键。" : "Scroll metrics tables sideways; keyboard users can focus a table region and use arrow keys."}</p>
                <div data-testid="benchmark-table" className="min-w-0 space-y-4">
                  {(["fair", "ours", "unfiltered"] as const).map((tier) => {
                    const group = (bench.systems ?? []).filter((s) => s.tier === tier);
                    if (group.length === 0) return null;

                    return (
                      <div key={tier}>
                        <h3 className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted">
                          {tier === "fair" ? (
                            <>
                              <Check size={8} className="text-emerald-600" /> {zh ? "A 组 — 共享失效过滤对比" : "Tier A — shared invalidation comparison"}
                            </>
                          ) : tier === "ours" ? (
                            <>
                              <Check size={8} className="text-blue-400" /> {zh ? "A 组 — 本项目" : "Tier A — ours"}
                            </>
                          ) : (
                            <>
                              <AlertTriangle size={8} className="text-amber-500" /> {zh ? "B 组 — 未过滤测量" : "Tier B — unfiltered measurement"}
                            </>
                          )}
                        </h3>
                        <div className="max-w-full overflow-x-auto rounded border border-line focus-visible:outline-accent" tabIndex={0} role="region" aria-label={zh ? `系统指标表 · ${tier}` : `System metrics table · ${tier}`}>
                        <table className="w-full min-w-[720px] border-collapse text-[12px]">
                          <thead>
                            <tr className="border-b border-line text-left text-[9px] uppercase tracking-wider text-muted">
                              <th scope="col" className="py-1.5 px-2">{zh ? "系统 / 表示策略" : "System / representation"}</th>
                              <th className="py-1.5 pr-3 text-right">R@5 %</th>
                              <th className="py-1.5 pr-3 text-right">R@10 %</th>
                              <th className="py-1.5 pr-3 text-right">NDCG@10 %</th>
                              <th className="py-1.5 pr-3 text-right">MRR</th>
                              <th scope="col" className="py-1.5 pr-3 text-right">{zh ? "陈旧泄漏 %" : "Labelled stale leak %"}</th>
                              <th scope="col" className="py-1.5 pr-3 text-right">{zh ? "陈旧结果 %" : "Labelled stale share %"}</th>
                              <th className="py-1.5 pr-3 text-right">Hijack %</th>
                              <th className="py-1.5 pr-3 text-right">p50 ms</th>
                              <th className="py-1.5 text-right">p99 ms</th>
                            </tr>
                          </thead>
                          <tbody>
                            {group.map((system) => {
                              const ours = system.tier === "ours";
                              return (
                                <tr
                                  key={system.name}
                                  className={`border-b border-line/50 ${
                                    ours ? "bg-accent/10 text-text" : "text-muted"
                                  }`}
                                >
                                  <th scope="row" className="py-1.5 px-2 text-left font-normal">
                                    <span
                                      className={ours ? "font-medium text-blue-300" : ""}
                                      title={system.description}
                                    >
                                      {system.name}
                                    </span>
                                    <span className="block text-[10px] text-muted">{system.representation ?? (zh ? "归档未记录表示策略" : "Representation not recorded in archive")}</span>
                                  </th>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.recall_at_5.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.recall_at_10.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.ndcg_at_10.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.mrr.toFixed(3)}
                                  </td>
                                  <td
                                    className={`py-1.5 pr-3 text-right font-mono ${
                                      system.stale_leakage_pct > 0 ? "text-amber-400" : ""
                                    }`}
                                  >
                                    {system.stale_leakage_pct.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.stale_share_of_window_pct === undefined ? "—" : system.stale_share_of_window_pct.toFixed(2)}
                                  </td>
                                  <td
                                    className={`py-1.5 pr-3 text-right font-mono ${
                                      system.guardrail_hijack_rate_pct > 0 ? "text-rose-400" : ""
                                    }`}
                                    title="a guardrail rule taking the top rank on a non-guardrail query"
                                  >
                                    {system.guardrail_hijack_rate_pct.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 pr-3 text-right font-mono">
                                    {system.p50_ms.toFixed(2)}
                                  </td>
                                  <td className="py-1.5 text-right font-mono">
                                    {system.p99_ms.toFixed(2)}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <section className="mt-4 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                    {zh ? "按查询类别 — Recall@10 (%)" : "By query kind — Recall@10 (%)"}
                  </h3>
                  <p className="mb-2 text-[9px] leading-3 text-faint">
                    An average hides where a system actually fails.{" "}
                    <span className="text-muted">Migration (old vocab)</span> names only
                    retired words, so the live answer is lexically unreachable;{" "}
                    <span className="text-muted">Migration (control)</span> is the same
                    question in the new words, which IS reachable.
                  </p>
                  <div className="max-w-full overflow-x-auto focus-visible:outline-accent" tabIndex={0} role="region" aria-label={zh ? "按查询类别的召回率" : "Recall by query kind"}>
                  <table className="w-full min-w-[540px] text-[11px]">
                    <thead>
                      <tr className="text-left text-[9px] uppercase text-faint">
                        <th className="py-1">System</th>
                        <th className="py-1 text-right">update</th>
                        <th className="py-1 text-right">multihop</th>
                        <th className="py-1 text-right">mig old</th>
                        <th className="py-1 text-right">mig ctl</th>
                        <th className="py-1 text-right">5-hop</th>
                        <th className="py-1 text-right">guardrail</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(bench.systems ?? []).map((system) => {
                        const cols: [string, string][] = [
                          ["update", "update"],
                          ["multihop", "multihop"],
                          ["migration_old_vocab", "migration_old_vocab"],
                          ["migration_new_vocab", "migration_new_vocab"],
                          ["deep_migration", "deep_migration"],
                          ["guardrail", "guardrail"],
                        ];
                        return (
                          <tr key={system.name} className="border-t border-line/40">
                            <td
                              className={`py-1 ${
                                system.tier === "ours" ? "text-blue-300" : "text-muted"
                              }`}
                            >
                              {system.name}
                            </td>
                            {cols.map(([key]) => {
                              const entry = system.by_kind[key];
                              return (
                                <td
                                  key={key}
                                  className="py-1 text-right font-mono text-muted"
                                  title={entry ? `n=${entry.count}` : "no samples"}
                                >
                                  {entry ? (entry.recall_at_10 * 100).toFixed(1) : "—"}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  </div>
                </section>

                <section className="mt-3 rounded border border-line bg-panel p-3">
                  <h3 className="mb-2 text-[10px] uppercase tracking-wider text-muted">
                    {zh ? "判定（由基准运行器计算）" : "Verdict (computed by the runner)"}
                  </h3>
                  <p className="mb-2 text-[9px] leading-3 text-faint">
                    A zero margin is a tie, not a win. Tier A compares complete systems, not the isolated effect of one mechanism. Tier B measures unfiltered staleness, not a competition.
                  </p>
                  {(bench.verdict ?? []).length === 0 && <p className="text-xs text-muted">{zh ? "归档未记录判定。" : "No verdicts recorded in this report."}</p>}
                  <ul data-testid="verdict-list" className="space-y-1">
                    {(bench.verdict ?? []).map((entry) => (
                      <li
                        key={`${entry.tier}-${entry.metric}`}
                        className="flex items-center gap-2 text-[10px]"
                      >
                        {entry.tier === "unfiltered" ? (
                          <AlertTriangle size={9} className="text-amber-500" />
                        ) : entry.outcome === "win" ? (
                          <Check size={9} className="text-emerald-600" />
                        ) : entry.outcome === "tie" ? (
                          <CircleDot size={9} className="text-muted" />
                        ) : (
                          <AlertTriangle size={9} className="text-rose-600" />
                        )}
                        <span className="rounded bg-ink px-1 text-[8px] uppercase text-faint">
                          {entry.tier}
                        </span>
                        <span className="text-muted">{entry.metric}</span>
                        <span className="rounded border border-line px-1 text-[9px] uppercase">{entry.outcome}</span>
                        <span
                          className={
                            entry.tier === "unfiltered"
                              ? "text-amber-400"
                              : entry.outcome === "win"
                                ? "text-emerald-400"
                                : entry.outcome === "tie"
                                  ? "text-muted"
                                  : "text-rose-400"
                          }
                        >
                          {entry.winner}
                        </span>
                        <span className="ml-auto font-mono text-faint">
                          {entry.margin_vs_next > 0 ? "+" : ""}
                          {entry.margin_vs_next.toFixed(2)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              </>
            )}
          </section>
  );
}
