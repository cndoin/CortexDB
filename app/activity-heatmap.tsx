"use client";

import { useEffect, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { activityLevel, parseActivityHeatmap, type ActivityHeatmap, type HeatmapDays } from "./lib/activity-heatmap";
import type { Locale } from "./i18n";


/** Two views of the same validated ledger snapshot; no extra queries and no fabricated sparklines. */
function DailyCharts({data, zh}: {data: ActivityHeatmap; zh: boolean}) {
  const daily = Array.from({length:data.days}, (_,i) => {
    const cells = data.cells.slice(i*24,i*24+24);
    return {
      date: new Date(Date.parse(data.start)+i*86_400_000).toISOString().slice(0,10),
      commits: cells.reduce((n,c)=>n+(c?.commits??0),0),
      operations: cells.reduce((n,c)=>n+(c?.operations??0),0),
    };
  });
  const charts = [
    {key:"commits",label:zh?"每日提交趋势":"Daily commit trend",color:"var(--metric-green)",bars:false},
    {key:"operations",label:zh?"每日记录操作":"Daily ledger operations",color:"var(--metric-purple)",bars:true},
  ] as const;
  const left=36, right=472, top=10, bottom=116;
  return <div className="my-3 grid min-w-0 gap-2 lg:grid-cols-2">
    {charts.map(({key,label,color,bars})=>{
      const max = Math.max(1,...daily.map(row=>row[key]));
      const ceiling = Math.max(1,Math.ceil(max/4)*4);
      const width=(right-left)/daily.length;
      const x=(i:number)=>left+width*(i+.5);
      const y=(n:number)=>bottom-(bottom-top)*n/ceiling;
      const points=daily.map((row,i)=>[x(i),y(row[key])].join(",")).join(" ");
      const labels=new Set(Array.from({length:Math.min(7,daily.length)},(_,i)=>Math.round(i*(daily.length-1)/(Math.min(7,daily.length)-1))));
      return <div key={key} className="dashboard-tile min-w-0 border border-line/50 p-3" data-testid={"heatmap-daily-"+key}>
        <h3 className="mb-2 text-center text-sm font-semibold text-text">{label}</h3>
        <svg className="block h-auto w-full" viewBox="0 0 480 146" role="img" aria-label={label+" · UTC"}>
          {Array.from({length:5},(_,i)=>{const n=ceiling*i/4;return <g key={i}><line x1={left} x2={right} y1={y(n)} y2={y(n)} className="dashboard-trend-grid"/><text x={left-5} y={y(n)+4} textAnchor="end" className="dashboard-chart-label">{Number.isInteger(n)?n:n.toFixed(1)}</text></g>;})}
          {daily.map((row,i)=>labels.has(i)&&<g key={row.date}><line x1={x(i)} x2={x(i)} y1={top} y2={bottom} className="dashboard-trend-grid"/><text x={x(i)} y={bottom+17} textAnchor="middle" className="dashboard-chart-label">{row.date.slice(5)}</text></g>)}
          {bars ? daily.map((row,i)=><rect key={row.date} x={x(i)-width*.37} width={width*.74} y={y(row[key])} height={bottom-y(row[key])} fill={color}><title>{row.date}: {row[key]}</title></rect>) : <>
            <polygon points={`${x(0)},${bottom} ${points} ${x(daily.length-1)},${bottom}`} fill={color} opacity=".13"/>
            <polyline points={points} fill="none" stroke={color} strokeWidth="2"/>
            {daily.map((row,i)=><circle key={row.date} cx={x(i)} cy={y(row[key])} r="3" fill={color}><title>{row.date}: {row[key]}</title></circle>)}
          </>}
        </svg>
        <details className="text-xs text-muted">
          <summary className="cursor-pointer min-h-8 py-2">{zh?"查看每日数值":"Daily values"}</summary>
          <table className="w-full text-sm"><thead><tr><th scope="col" className="text-left">{zh?"UTC 日期":"UTC date"}</th><th scope="col" className="text-right">{zh?"数量":"Count"}</th></tr></thead><tbody>{daily.map(row=><tr key={row.date}><th scope="row" className="text-left font-normal">{row.date}</th><td className="text-right tabular-nums">{row[key]}</td></tr>)}</tbody></table>
        </details>
      </div>;
    })}
  </div>;
}

export default function ActivityHeatmapPanel({locale, revision}: {locale: Locale; revision: unknown}) {
  const zh = locale === "zh";
  const [days, setDays] = useState<HeatmapDays>(7);
  const [metric, setMetric] = useState<"commits" | "operations">("commits");
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<{ kind: "loading" | "error" } | { kind: "ready"; data: ActivityHeatmap }>({kind:"loading"});
  useEffect(() => {
    const controller = new AbortController();
    setState({kind:"loading"});
    void (async () => {
      try {
        const res = await fetch("/api/activity-heatmap?days=" + days, {cache:"no-store", signal: controller.signal});
        if (!res.ok) throw new Error("Activity unavailable");
        const data = parseActivityHeatmap(await res.json(), days);
        if (!data) throw new Error("Invalid activity data");
        if (!controller.signal.aborted) setState({kind:"ready",data});
      } catch {
        if (!controller.signal.aborted) setState({kind:"error"});
      }
    })();
    return () => controller.abort();
  }, [days, refresh, revision]);

  const data = state.kind === "ready" && state.data.days === days ? state.data : null;
  const countLabel = metric === "commits" ? (zh ? "提交" : "Commits") : (zh ? "操作" : "Operations");
  const values = data?.cells.filter(cell => cell !== null).map(cell => cell[metric]) ?? [];
  const total = values.reduce((sum, n) => sum+n, 0);
  const hours = values.filter(n => n > 0).length;
  const peak = Math.max(0,...values);
  const time = data ? new Date(data.asOf).toISOString().slice(0,16).replace("T"," ") : "";
  return <section data-testid="overview-activity-heatmap" aria-labelledby="activity-heatmap-title" className="min-w-0 rounded-xl border border-line bg-panel p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 id="activity-heatmap-title" className="flex items-center gap-2 text-base font-semibold text-text"><Activity size={19} className="shrink-0 text-accent" aria-hidden="true"/>{zh?"记忆活动热力图":"Memory activity heatmap"}</h2>
        <p className="mt-1 text-sm text-muted">{zh?"按小时统计实际写入历史 · UTC · 今日未结束 · 非检索量":"Recorded history by hour · UTC · today is partial · not retrieval volume"}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="sr-only" htmlFor="heatmap-range">{zh?"时间范围":"Time range"}</label>
        <select id="heatmap-range" data-testid="heatmap-range" value={days} onChange={e=>setDays(e.target.value==="30"?30:7)} className="min-h-11 rounded-md border border-line bg-ink px-3 text-sm text-text">
          <option value="7">{zh?"最近 7 天":"Last 7 days"}</option><option value="30">{zh?"最近 30 天":"Last 30 days"}</option>
        </select>
        <label className="sr-only" htmlFor="heatmap-metric">{zh?"统计指标":"Activity metric"}</label>
        <select id="heatmap-metric" data-testid="heatmap-metric" value={metric} onChange={e=>setMetric(e.target.value==="operations"?"operations":"commits")} className="min-h-11 rounded-md border border-line bg-ink px-3 text-sm text-text">
          <option value="commits">{zh?"提交数":"Commits"}</option><option value="operations">{zh?"操作数":"Operations"}</option>
        </select>
        <button type="button" data-testid="heatmap-refresh" onClick={()=>setRefresh(n=>n+1)} className="flex min-h-11 items-center gap-2 rounded-md border border-line px-3 text-sm text-text hover:bg-ink" aria-label={zh?"刷新热力图":"Refresh activity heatmap"}><RefreshCw size={15} aria-hidden="true"/>{zh?"刷新":"Refresh"}</button>
      </div>
    </div>
    {state.kind==="error" ? <p data-testid="heatmap-error" role="alert" className="mt-4 text-sm text-muted">{zh?"无法读取活动历史，请刷新重试。":"Activity unavailable. Refresh to retry."}</p>
      : !data ? <p role="status" className="mt-4 text-sm text-muted">{zh?"正在读取活动历史…":"Loading activity history…"}</p> : <>
      <div className="my-4 grid grid-cols-3 gap-2" aria-label={zh?"活动摘要":"Activity summary"}>
        {[[countLabel,total],[zh?"活跃小时":"Active hours",hours],[zh?"单小时峰值":"Peak hour",peak]].map(([label,n],i)=><div key={String(label)} className="min-w-0 rounded-lg border border-line/50 bg-ink p-3">
          <div className="text-xs text-muted">{label}</div><div data-testid={"heatmap-stat-"+i} className="mt-1 break-words text-lg font-semibold tabular-nums text-text sm:text-xl">{Number(n).toLocaleString(zh?"zh-CN":"en-US")}</div>
        </div>)}
      </div>
      <DailyCharts data={data} zh={zh} />
      <div className="activity-scroll relative min-w-0 max-w-full overflow-x-auto rounded-md" tabIndex={0} role="region" aria-label={zh?"按 UTC 日期与小时排列，可横向滚动":"UTC date and hour grid, horizontally scrollable"}>
        <table className="activity-heatmap-table" data-testid="heatmap-grid">
          <caption className="sr-only">{countLabel}{zh?"：每格为对应小时的实际记录数，未来时段无数据。":" per hour; future hours have no data."}</caption>
          <thead><tr><th scope="col">{zh?"日期":"Date"}</th>{Array.from({length:24},(_,h)=><th key={h} scope="col" className="text-center">{String(h).padStart(2,"0")}</th>)}</tr></thead>
          <tbody>{Array.from({length:days},(_,d)=>{
            const date=new Date(Date.parse(data.start)+d*86_400_000).toISOString().slice(0,10);
            return <tr key={date}><th scope="row" title={date}><time dateTime={date}>{date.slice(5)}</time></th>{data.cells.slice(d*24,d*24+24).map((cell,h)=>{
              const n=cell?.[metric];
              const label=cell===null?(zh?"未来时段":"Future hour"):`${n} ${countLabel}`;
              return <td key={h} className="activity-heatmap-cell" data-level={cell===null?"future":activityLevel(n!)} aria-label={label} title={`${date} ${String(h).padStart(2,"0")}:00 UTC · ${label}`}><span aria-hidden="true">{cell===null?"–":n===0?"·":n!>99?"99+":n}</span><span className="sr-only">{label}</span></td>;
            })}</tr>;
          })}</tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted">
        <div className="flex flex-wrap items-center gap-1" aria-label={zh?"热度图例":"Heatmap legend"}>
          {["0","1","2","3–4","5–6","7–8","9","10+"].map((label,i)=><span key={label} className="flex min-w-10 flex-col items-center gap-0.5"><span aria-hidden="true" data-level={i} className="activity-heatmap-cell block h-2 w-full rounded-none"/>{label}</span>)}
          <span className="flex items-center gap-1"><span aria-hidden="true" data-level="future" className="activity-heatmap-cell inline-block h-3 w-3 rounded-sm"/>{zh?"未来":"Future"}</span>
        </div>
        <span>{zh?"采样":"As of"} {time} UTC</span>
      </div>
      {total===0 && <p role="status" className="mt-3 text-sm text-muted">{zh?"本时间范围内没有记录到活动。":"No recorded activity in this time range."}</p>}
      {data.unplaced>0 && <p className="mt-3 text-sm text-muted">{zh?`历史中有 ${data.unplaced} 条时间无法解析的提交未纳入统计。`:`${data.unplaced} commits in history have unreadable timestamps and are excluded.`}</p>}
      <p className="mt-2 text-xs text-muted">{zh?"提交数包含保留在日志中的回滚历史；操作数是提交下记录的操作，不等同于用户点击或模型调用。":"Commits include retained rollback history; operations count ledger operations, not clicks or model calls."}</p>
    </>}
  </section>;
}
