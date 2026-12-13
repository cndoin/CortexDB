"use client";

import { useCallback, useEffect, useState } from "react";
import type { Locale } from "./i18n";
import type { ResourceSample } from "./lib/resource-history";

interface DatabaseStatus {
  schema: number;
  journal: string;
  logicalBytes: number;
  reusableBytes: number;
  walBytes: number;
  rssBytes: number;
  heapUsedBytes: number;
  uptimeSeconds: number;
  counts: { nodes: number; edges: number; commits: number };
  archived: number;
  embeddingCacheRows: number;
  resourceHistory: ResourceSample[];
  projectActivity: {
    status: string;
    events?: { request?: string; commit?: { id: number; hash: string }; at: string; actor: string; role: string; transport: string; operation: string; stage: string }[];
  };
}

export default function DatabaseStatusPanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [status, setStatus] = useState<DatabaseStatus | null>(null);
  const [error, setError] = useState(false);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/database-status", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal,
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (!signal?.aborted) {
        setStatus(data);
        setError(false);
      }
    } catch {
      if (!signal?.aborted) setError(true);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => {
      if (!document.hidden) void refresh(controller.signal);
    }, 60_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [refresh]);

  const integer = new Intl.NumberFormat(locale);
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const size = (bytes: number) => `${decimal.format(bytes / 1024 ** 2)} MiB`;
  const history = status?.resourceHistory.slice(-72) ?? [];
  const peak = Math.max(1, ...history.map(({ rss }) => rss));
  const rows = status ? [
    [zh ? "记忆 / 归档" : "Memories / archived", `${integer.format(status.counts.nodes)} / ${integer.format(status.archived)}`],
    [zh ? "关系 / 提交" : "Relationships / commits", `${integer.format(status.counts.edges)} / ${integer.format(status.counts.commits)}`],
    [zh ? "SQLite 版本 / 日志模式" : "Schema / journal mode", `${status.schema} / ${status.journal.toUpperCase()}`],
    [zh ? "库页大小 / 可复用空间" : "Database pages / reusable space", `${size(status.logicalBytes)} / ${size(status.reusableBytes)}`],
    [zh ? "WAL 大小" : "WAL size", size(status.walBytes)],
    [zh ? "向量缓存条目" : "Cached embeddings", integer.format(status.embeddingCacheRows)],
    [zh ? "进程 RSS / 已用堆" : "Process RSS / heap used", `${size(status.rssBytes)} / ${size(status.heapUsedBytes)}`],
    [zh ? "进程运行时间（秒）" : "Process uptime (seconds)", integer.format(status.uptimeSeconds)],
  ] : [];

  return <section data-testid="database-status-panel" className="space-y-3 rounded-lg border border-line bg-panel p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-semibold">{zh ? "数据库与进程状态" : "Database and process status"}</h2>
      <button onClick={() => void refresh()} className="rounded border border-line px-3 py-2 text-sm">{zh ? "刷新" : "Refresh"}</button>
    </div>
    {status && <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {rows.map(([label, value]) => <div key={label} className="rounded border border-line p-3">
        <dt className="text-sm text-muted">{label}</dt>
        <dd className="mt-1 font-mono text-sm tabular-nums">{value}</dd>
      </div>)}
    </dl>}
    {history.length > 0 && <section className="space-y-2 border-t border-line pt-3" data-testid="resource-history">
      <h3 className="font-semibold">{zh ? "Inspector 进程内存历史" : "Inspector process memory history"}</h3>
      <div className="flex h-24 items-end gap-px rounded border border-line bg-ink p-2" aria-hidden="true">
        {history.map((sample) => <div key={sample.at} className="min-w-0 flex-1 rounded-t bg-accent"
          title={new Date(sample.at).toLocaleString(locale) + " · " + size(sample.rss)}
          style={{ height: Math.max(2, sample.rss / peak * 100) + "%" }} />)}
      </div>
      <p className="text-xs text-muted">{zh ? "仅在此面板打开时采样，每五分钟保留最近一次数据。" : "Samples are collected while this panel is open. The latest sample in each five-minute interval is retained."}</p>
      <details className="text-sm">
        <summary>{zh ? "最近采样明细" : "Recent samples"}</summary>
        <table className="mt-1 w-full text-left text-xs">
          <thead><tr><th>{zh ? "采样时间" : "Sample time"}</th><th>RSS</th><th>{zh ? "堆" : "Heap"}</th><th>WAL</th></tr></thead>
          <tbody>{history.slice(-10).reverse().map((sample) => <tr key={sample.at}>
            <td>{new Date(sample.at).toLocaleString(locale)}</td><td>{size(sample.rss)}</td><td>{size(sample.heap)}</td><td>{size(sample.wal)}</td>
          </tr>)}</tbody>
        </table>
      </details>
    </section>}
    {status && <div className="space-y-2 border-t border-line pt-3" data-testid="project-activity">
      <h3 className="font-semibold">{zh ? "项目 Agent 变更记录" : "Project agent changes"}</h3>
      {status.projectActivity.status === "unconfigured" && <p className="text-sm text-muted">{zh ? "为当前项目配置审计日志后，这里会显示 REST 和 MCP 的变更记录。" : "Configure a project audit log to view REST and MCP mutations for this database."}</p>}
      {status.projectActivity.status === "unavailable" && <p role="alert" className="text-sm text-red-500">{zh ? "无法读取项目审计日志。" : "Project audit log unavailable."}</p>}
      {status.projectActivity.events?.length === 0 && <p className="text-sm text-muted">{zh ? "最近的日志中没有此项目的变更记录。" : "The recent log has no changes for this project."}</p>}
      <ul className="space-y-1 text-sm">{status.projectActivity.events?.map((event, index) => <li key={`${event.at}-${event.actor}-${index}`} className="flex flex-wrap gap-x-3 rounded border border-line p-2">
        <time dateTime={event.at}>{new Date(event.at).toLocaleString(locale)}</time>
        <span className="font-mono">{event.transport.toUpperCase()} · {event.operation}</span>
        <span>{event.role} · {event.stage}</span>
        <span className="font-mono text-muted">{event.actor}</span>
        {event.request && <span className="font-mono text-muted">req {event.request}</span>}
        {event.commit && <span className="font-mono">#{event.commit.id} · {event.commit.hash}</span>}
      </li>)}</ul>
    </div>}
    {error && <p role="alert" className="text-sm text-red-500">{zh ? "无法读取数据库状态。" : "Could not read database status."}</p>}
  </section>;
}
