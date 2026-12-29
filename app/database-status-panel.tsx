"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "./i18n";
import type { ResourceSample } from "./lib/resource-history";
import { useInspectorAccess } from "./inspector-access";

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

function validStatus(value: unknown): value is DatabaseStatus {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<DatabaseStatus>;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return typeof data.journal === "string" &&
    [data.schema, data.logicalBytes, data.reusableBytes, data.walBytes, data.rssBytes,
      data.heapUsedBytes, data.uptimeSeconds, data.archived, data.embeddingCacheRows,
      data.counts?.nodes, data.counts?.edges, data.counts?.commits].every(count) &&
    Array.isArray(data.resourceHistory) && data.resourceHistory.every(sample =>
      sample && [sample.at, sample.rss, sample.heap, sample.wal].every(count) && Number.isFinite(new Date(sample.at).getTime())) &&
    !!data.projectActivity && ["ready", "unavailable", "unconfigured"].includes(data.projectActivity.status) &&
    (data.projectActivity.status !== "ready" || Array.isArray(data.projectActivity.events)) &&
    (data.projectActivity.events === undefined || (Array.isArray(data.projectActivity.events) &&
      data.projectActivity.events.every(event => event && typeof event.at === "string" && Number.isFinite(Date.parse(event.at)) &&
        (event.request === undefined || typeof event.request === "string") &&
        (event.commit === undefined || (event.commit && count(event.commit.id) && typeof event.commit.hash === "string")) &&
        typeof event.transport === "string" && typeof event.operation === "string" &&
        typeof event.role === "string" && typeof event.stage === "string" && typeof event.actor === "string")));
}

export default function DatabaseStatusPanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const { checking, canWrite, notice } = useInspectorAccess(zh);
  const [status, setStatus] = useState<DatabaseStatus | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(async (signal?: AbortSignal, background = false) => {
    const attempt = ++sequence.current;
    setLoading(true);
    setError(false);
    if (!background) setStatus(null);
    try {
      const timeout = AbortSignal.timeout(30_000);
      const options = { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout } as const;
      const response = await fetch("/api/database-status", canWrite ? {
        ...options, method: "POST", headers: { "Content-Type": "application/json" },
      } : options);
      if (!response.ok) throw new Error();
      const data: unknown = await response.json();
      if (!validStatus(data)) throw new Error("Invalid status");
      if (!signal?.aborted && sequence.current === attempt) {
        setStatus(data);
        setCheckedAt(Date.now());
      }
    } catch {
      if (!signal?.aborted && sequence.current === attempt) { setStatus(null); setError(true); }
    } finally {
      if (!signal?.aborted && sequence.current === attempt) setLoading(false);
    }
  }, [canWrite]);
  useEffect(() => {
    if (checking) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => {
      if (!document.hidden) void refresh(controller.signal, true);
    }, 60_000);
    return () => { clearInterval(timer); controller.abort(); sequence.current++; };
  }, [checking, refresh]);

  const integer = new Intl.NumberFormat(locale);
  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const size = (bytes: number) => `${decimal.format(bytes / 1024 ** 2)} MiB`;
  const history = status?.resourceHistory.slice(-72) ?? [];
  const peak = Math.max(1, ...history.map(({ rss }) => rss));
  const groups = status ? [
    { label: zh ? "数据库内容" : "Database inventory", rows: [
      [zh ? "记忆 / 归档" : "Memories / archived", `${integer.format(status.counts.nodes)} / ${integer.format(status.archived)}`],
      [zh ? "关系 / 提交" : "Relationships / commits", `${integer.format(status.counts.edges)} / ${integer.format(status.counts.commits)}`],
      [zh ? "向量缓存条目" : "Cached embeddings", integer.format(status.embeddingCacheRows)],
    ] },
    { label: zh ? "存储与结构" : "Storage and schema", rows: [
      [zh ? "数据库结构版本 / 日志模式" : "Schema / journal mode", `${status.schema} / ${status.journal.toUpperCase()}`],
      [zh ? "库页大小 / 可复用空间" : "Database pages / reusable space", `${size(status.logicalBytes)} / ${size(status.reusableBytes)}`],
      [zh ? "WAL 大小" : "WAL size", size(status.walBytes)],
    ] },
    { label: zh ? "进程资源" : "Process resources", rows: [
      [zh ? "进程 RSS / 已用堆" : "Process RSS / heap used", `${size(status.rssBytes)} / ${size(status.heapUsedBytes)}`],
      [zh ? "进程运行时间（秒）" : "Process uptime (seconds)", integer.format(status.uptimeSeconds)],
    ] },
  ] : [];
  const latestSample = history.at(-1);
  const firstSample = history[0];
  const sampleTime = new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" });

  return <section data-testid="database-status-panel" className="space-y-3 rounded-lg border border-line bg-panel p-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="font-semibold">{zh ? "数据库与进程状态" : "Database and process status"}</h2>
      <button type="button" disabled={loading || checking} onClick={() => void refresh()} className="min-h-11 rounded border border-line px-3 py-2 text-sm disabled:opacity-50">{zh ? "刷新" : "Refresh"}</button>
    </div>
    <p className="text-xs text-muted">{zh ? "当前 Inspector 进程与选定数据库；不是整台主机的资源用量。" : "Selected database and this Inspector process, not whole-machine resource usage."}</p>
    {notice}
    {loading && !checking && !status && <p role="status" className="text-sm text-muted">{zh ? "正在读取数据库状态…" : "Loading database status…"}</p>}
    {status && checkedAt !== null && <p className="text-xs text-muted">{zh ? "检查时间" : "Checked at"} · {new Date(checkedAt).toLocaleString(locale)}</p>}
    {status && <div className="ix-db-stats grid gap-4 lg:grid-cols-3" aria-label={zh ? "数据库状态指标" : "Database status metrics"}>
      {groups.map(group => <section key={group.label} className="min-w-0 rounded-lg border border-line bg-ink p-3">
        <h3 className="text-sm font-semibold text-text">{group.label}</h3>
        <dl className="mt-2 divide-y divide-line/40">
          {group.rows.map(([label, value]) => <div key={label} className="min-w-0 py-2.5">
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="mt-1 break-words font-mono text-base font-semibold tabular-nums text-text">{value}</dd>
          </div>)}
        </dl>
      </section>)}
    </div>}
    {status && !history.length && <p className="ix-empty">{zh ? "暂无历史采样。" : "No historical samples yet."}</p>}
    {history.length > 0 && <section className="space-y-2 border-t border-line pt-3" data-testid="resource-history">
      <h3 className="font-semibold">{zh ? "Inspector 进程内存历史" : "Inspector process memory history"}</h3>
      <p className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted">
        <span>{zh ? "最近采样 RSS" : "Latest sampled RSS"} <strong className="font-mono text-text">{size(latestSample!.rss)}</strong></span>
        <span>{zh ? "本图最高 RSS" : "Peak RSS in chart"} <strong className="font-mono text-text">{size(peak)}</strong></span>
        <span>{history.length} {zh ? "次采样" : "samples"}</span>
      </p>
      <div className="ix-memory-chart relative flex h-28 items-end gap-px rounded border border-line bg-ink p-2" aria-hidden="true">
        {history.map((sample) => <div key={sample.at} className="min-w-0 flex-1 rounded-t bg-accent"
          title={new Date(sample.at).toLocaleString(locale) + " · " + size(sample.rss)}
          style={{ height: Math.max(0, sample.rss / peak * 100) + "%" }} />)}
      </div>
      <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
        <span>{sampleTime.format(firstSample!.at)}</span><span>{sampleTime.format(latestSample!.at)}</span>
      </div>
      <p className="text-xs text-muted">{zh ? "柱高按本图最高采样值缩放；不是全时段峰值。" : "Bars are scaled to the highest sampled value in this chart, not a lifetime peak."}</p>
      <p className="text-xs text-muted">{!canWrite ? (zh ? "已暂停保存历史采样。" : "Saving history samples is paused.")
        : zh ? "仅在此面板打开时采样，每五分钟保留最近一次数据。" : "Samples are collected while this panel is open. The latest sample in each five-minute interval is retained."}</p>
      <details className="text-sm">
        <summary>{zh ? "最近采样明细" : "Recent samples"}</summary>
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label={zh ? "资源采样明细" : "Resource sample table"}>
        <table className="mt-1 min-w-[420px] w-full text-left text-xs">
          <thead><tr><th>{zh ? "采样时间" : "Sample time"}</th><th>RSS</th><th>{zh ? "堆" : "Heap"}</th><th>WAL</th></tr></thead>
          <tbody>{history.slice(-10).reverse().map((sample) => <tr key={sample.at}>
            <td>{new Date(sample.at).toLocaleString(locale)}</td><td>{size(sample.rss)}</td><td>{size(sample.heap)}</td><td>{size(sample.wal)}</td>
          </tr>)}</tbody>
        </table>
        </div>
      </details>
    </section>}
    {status && <div className="space-y-2 border-t border-line pt-3" data-testid="project-activity">
      <h3 className="font-semibold">{zh ? "项目 Agent 变更记录" : "Project agent changes"}</h3>
      {status.projectActivity.status === "unconfigured" && <p className="text-sm text-muted">{zh ? "为当前项目配置审计日志后，这里会显示 REST 和 MCP 的变更记录。" : "Configure a project audit log to view REST and MCP mutations for this database."}</p>}
      {status.projectActivity.status === "unavailable" && <p role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-sm font-medium text-text">{zh ? "无法读取项目审计日志。" : "Project audit log unavailable."}</p>}
      {status.projectActivity.events?.length === 0 && <p className="text-sm text-muted">{zh ? "最近的日志中没有此项目的变更记录。" : "The recent log has no changes for this project."}</p>}
      <ul className="space-y-1 text-sm">{status.projectActivity.events?.map((event, index) => <li key={`${event.at}-${event.actor}-${index}`} className="flex min-w-0 flex-wrap gap-x-3 rounded border border-line p-2">
        <time dateTime={event.at}>{new Date(event.at).toLocaleString(locale)}</time>
        <span className="min-w-0 break-all font-mono">{event.transport.toUpperCase()} · {event.operation}</span>
        <span className="min-w-0 break-words">{event.role} · {event.stage}</span>
        <span className="min-w-0 break-all font-mono text-muted">{event.actor}</span>
        {event.request && <span className="min-w-0 break-all font-mono text-muted">req {event.request}</span>}
        {event.commit && <span className="min-w-0 break-all font-mono">#{event.commit.id} · {event.commit.hash}</span>}
      </li>)}</ul>
    </div>}
    {error && <p role="alert" className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-sm font-medium text-text">{zh ? "无法读取数据库状态。" : "Could not read database status. Refresh to retry; no current readings are available."}</p>}
  </section>;
}
