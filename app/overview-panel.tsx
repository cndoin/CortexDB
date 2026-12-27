"use client";

import { ArrowRight, CircleDot, CircleSlash, Database, GitCommitVertical, Network, Package, Search, Settings, ShieldCheck } from "lucide-react";
import type { Locale } from "./i18n";
import ActivityHeatmapPanel from "./activity-heatmap";

type Destination = "graph" | "timeline" | "commits" | "context" | "comparison" | "verify" | "management" | "diff";

interface OverviewProps {
  locale: Locale;
  inventoryState: "loading" | "ready" | "error";
  commitsState: "loading" | "ready" | "error";
  stats: { nodes: number; live: number; invalidated: number; edges: number; commits: number };
  commits: { id: number; message: string; created_at: string; op_count: number }[];
  onNavigate: (destination: Destination) => void;
  onImport: () => void;
  onRetryInventory: () => void;
  onRetryCommits: () => void;
}

export default function OverviewPanel({ locale, inventoryState, commitsState, stats, commits, onNavigate, onImport, onRetryInventory, onRetryCommits }: OverviewProps) {
  const zh = locale === "zh";
  const ready = inventoryState === "ready";
  const empty = ready && stats.nodes === 0;
  const actions = [
    { key: "graph", icon: Search, title: zh ? "查询记忆" : "Find a memory", description: zh ? "用自然语言检索，查看命中、关联及排名原因。" : "Ask in natural language and see what matched, how it connects, and why it ranked." },
    { key: "context", icon: Package, title: zh ? "编译上下文" : "Build context", description: zh ? "在指定 token 预算内整理相关记忆。" : "Collect relevant memories within a token budget." },
    { key: "timeline", icon: Network, title: zh ? "浏览记忆历史" : "Explore memory history", description: zh ? "浏览事实版本与替代关系，理解信息变化。" : "Explore stored versions and supersession relationships to understand what changed." },
    { key: "verify", icon: ShieldCheck, title: zh ? "检查操作规则" : "Check an action", description: zh ? "先检查规则匹配情况；通过不代表安全证明。" : "Check an action against configured rules. A pass is not a safety proof." },
  ] as const;
  const metrics = [
    { key: "live", icon: CircleDot, label: zh ? "未失效记忆" : "Not invalidated", value: stats.live, destination: "timeline" },
    { key: "invalidated", icon: CircleSlash, label: zh ? "已失效" : "Invalidated", value: stats.invalidated, destination: "timeline" },
    { key: "edges", icon: Network, label: zh ? "关系" : "Relationships", value: stats.edges, destination: "graph" },
    { key: "commits", icon: GitCommitVertical, label: zh ? "提交" : "Commits", value: stats.commits, destination: "commits" },
  ] as const;

  return (
    <div data-testid="overview-panel" className="cortex-dashboard mx-auto max-w-[96rem] space-y-3 pb-4">
      <section className="dashboard-intro border-b border-line/60 pb-3">
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted">
                <Database size={14} aria-hidden="true" />
                {zh ? "当前所选数据库" : "Selected database"}
              </span>
              <div aria-live="polite" className="flex items-center gap-2 text-xs text-muted">
                <span className="rounded border border-line px-2 py-0.5">
                  {ready ? (zh ? "数据已读取" : "Inventory loaded") : inventoryState === "loading" ? (zh ? "正在读取数据…" : "Loading inventory…") : (zh ? "数据库暂不可用" : "Inventory unavailable")}
                </span>
                {inventoryState === "error" && <button type="button" className="min-h-10 rounded border border-line px-2 py-1 text-accent" onClick={onRetryInventory}>{zh ? "重试" : "Retry"}</button>}
              </div>
            </div>
            <h1 className="mt-1 text-xl font-semibold tracking-tight text-text sm:text-2xl">{zh ? "记忆工作台" : "Memory workspace"}</h1>
            <p className="mt-1 max-w-2xl text-sm leading-snug text-muted">
              {zh ? "查询记忆、查看关联、追踪历史版本。" : "Retrieve memories, explore relationships and trace stored versions."}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" data-testid="overview-primary" onClick={empty ? onImport : () => onNavigate("graph")} className="flex min-h-11 items-center gap-2 rounded-md bg-blue-700 px-3 py-2 text-sm font-semibold text-white hover:bg-blue-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              {empty ? (zh ? "导入第一批记忆" : "Import your first memories") : (zh ? "开始查询" : "Start a retrieval")}
              <ArrowRight size={15} aria-hidden="true" />
            </button>
            <button type="button" onClick={() => onNavigate("management")} className="flex min-h-11 items-center gap-2 rounded-md border border-line px-3 py-2 text-sm font-medium text-text hover:bg-ink">
              <Settings size={15} aria-hidden="true" />{zh ? "管理数据库" : "Manage database"}
            </button>
          </div>
        </div>
        {empty && <p role="status" className="mt-3 text-sm text-muted">{zh ? "当前数据库为空。请从管理面板导入受支持的文件，之后再检索。" : "This database is empty. Import a supported file from Management before searching."}</p>}
      </section>

      <section aria-label={zh ? "数据库概况" : "Database summary"}>
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-1"><h2 className="text-base font-semibold text-text">{zh ? "数据库概况" : "Database summary"}</h2>
        <span className="text-xs text-muted">{zh ? "当前数据库计数 · 未失效不代表现时有效" : "Database counts · not invalidated does not imply current validity"}</span></div>
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          {metrics.map(({ key, icon: Icon, label, value, destination }) => (
            <button key={key} type="button" onClick={() => onNavigate(destination)} className="dashboard-tile group min-h-[86px] min-w-0 border border-line px-3 py-2 text-left transition-colors hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted"><Icon size={15} className="shrink-0 text-accent" aria-hidden="true" /><span className="min-w-0 flex-1">{label}</span><ArrowRight size={13} className="shrink-0 group-hover:text-accent" aria-hidden="true" /></div>
              <div data-testid={`overview-count-${key}`} className="dashboard-metric my-1 font-semibold tabular-nums" style={{color: ready ? ({live:"var(--metric-green)", invalidated:"var(--metric-red)", edges:"var(--metric-blue)", commits:"var(--metric-amber)"} as const)[key] : "var(--muted)"}}>{ready ? value.toLocaleString(locale === "zh" ? "zh-CN" : "en-US") : "—"}</div>
              <div className="text-xs text-muted">{zh ? "查看详情" : "View details"}</div>
            </button>
          ))}
        </div>
      </section>

      <ActivityHeatmapPanel locale={locale} revision={commits} />

      <section aria-label={zh ? "工作流程" : "Workflows"}>
        <h2 className="mb-3 text-base font-semibold text-text">{zh ? "常用工作流程" : "Common workflows"}</h2>
        <div className="grid gap-2 sm:grid-cols-2">
          {actions.map(({ key, icon: Icon, title, description }) => (
            <button type="button" key={key} onClick={() => onNavigate(key)} className="group flex min-w-0 items-start gap-2 rounded-md border border-line bg-panel p-3 text-left hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-ink text-accent"><Icon size={18} aria-hidden="true" /></span>
              <span className="min-w-0 flex-1"><span className="block font-semibold text-text">{title}</span><span className="mt-1 block text-sm leading-relaxed text-muted">{description}</span></span>
              <ArrowRight size={16} className="mt-1 shrink-0 text-muted group-hover:text-accent" aria-hidden="true" />
            </button>
          ))}
        </div>
      </section>

      <section className="rounded-xl border border-line bg-panel p-4 sm:p-5" aria-label={zh ? "最近提交" : "Recent commits"}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-text">{zh ? "最近提交" : "Recent commits"}</h2>
          <button type="button" onClick={() => onNavigate("commits")} className="flex min-h-11 items-center gap-1 text-sm font-medium text-accent hover:underline">{zh ? "查看完整历史" : "View all history"}<ArrowRight size={14} aria-hidden="true" /></button>
        </div>
        {commitsState === "loading" ? <p role="status" className="mt-3 text-sm text-muted">{zh ? "正在加载提交…" : "Loading commits…"}</p>
          : commitsState === "error" ? <p role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted">{zh ? "无法读取提交历史。" : "Commit history unavailable."}<button type="button" onClick={onRetryCommits} className="min-h-10 rounded border border-line px-2 py-1 text-accent">{zh ? "重试" : "Retry"}</button></p>
          : commits.length === 0 ? <p className="mt-3 text-sm text-muted">{zh ? "尚无提交。" : "No commits yet."}</p>
          : <ul data-testid="overview-recent-commits" className="mt-3 divide-y divide-line">
            {commits.slice(0, 3).map(commit => <li key={commit.id} className="flex flex-wrap items-center gap-2 py-3 text-sm"><GitCommitVertical size={16} className="shrink-0 text-accent" aria-hidden="true" /><span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-text">{commit.message}</span><span className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted"><span className="font-mono">#{commit.id} · {commit.op_count} {zh ? "项操作" : "ops"}</span>{!Number.isNaN(Date.parse(commit.created_at)) && <time dateTime={commit.created_at}>{new Date(commit.created_at).toLocaleString(zh ? "zh-CN" : "en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>}</span></li>)}
          </ul>}
      </section>
    </div>
  );
}
