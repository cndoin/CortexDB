"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { heatmapLevel, heatmapBands, parseActivityHeatmap, type ActivityHeatmap, type HeatmapDays, type HeatmapScale } from "./lib/activity-heatmap";
import type { Locale } from "./i18n";
import { localHourStartLabel } from "./lib/local-hour-start";
import ActivityDistributionPanel, { distributionMove } from "./activity-distribution-panel";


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
  return <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-1">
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
        <p className="text-center text-xs text-muted">{zh?"* 今日截至采样时刻":"* Today is partial"}</p>
        <svg className="block h-auto w-full" viewBox="0 0 480 146" role="img" aria-label={label+" · UTC"}>
          {Array.from({length:5},(_,i)=>{const n=ceiling*i/4;return <g key={i}><line x1={left} x2={right} y1={y(n)} y2={y(n)} className="dashboard-trend-grid"/><text x={left-5} y={y(n)+4} textAnchor="end" className="dashboard-chart-label">{Number.isInteger(n)?n:n.toFixed(1)}</text></g>;})}
          {daily.map((row,i)=>labels.has(i)&&<g key={row.date}><line x1={x(i)} x2={x(i)} y1={top} y2={bottom} className="dashboard-trend-grid"/><text x={x(i)} y={bottom+17} textAnchor="middle" className="dashboard-chart-label">{row.date.slice(5)}{i===daily.length-1?"*":""}</text></g>)}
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

/** Dense heatmap with one tab stop and persistent exact-value details for touch/keyboard. */
function HourGrid({data, metric, zh, scale, peak, showValues}: {
  data:ActivityHeatmap;metric:"commits"|"operations";zh:boolean;scale:HeatmapScale;peak:number;showValues:boolean
}) {
  const [index,setIndex]=useState(()=>{
    const first=(data.days-1)*24;
    let selected=first;
    for(let i=first;i<data.cells.length;i++) {
      const cell=data.cells[i];
      if(cell && (data.cells[selected]?.[metric]??-1)<cell[metric]) selected=i;
    }
    return selected;
  });
  const buttons=useRef(new Map<number,HTMLButtonElement>());
  const viewport=useRef<HTMLDivElement>(null);
  const label=(i:number)=>{
    const at=new Date(Date.parse(data.start)+i*3_600_000).toISOString().slice(0,16).replace("T"," ");
    const cell=data.cells[i];
    return cell===null ? at+" UTC · "+(zh?"未来时段":"Future hour") : at+" UTC · "+cell.commits+(zh?" 条提交，":" commits, ")+cell.operations+(zh?" 个记录操作":" ledger operations");
  };
  useEffect(()=>{
    const view=viewport.current, cell=buttons.current.get(index);
    if(view&&cell&&view.scrollWidth>view.clientWidth) {
      // Align the selected active hour on mobile; keep the date column pinned.
      view.scrollLeft=Math.max(0,view.scrollLeft+cell.getBoundingClientRect().left-view.getBoundingClientRect().left-view.clientWidth/2);
    }
  },[]); // initial viewport only; subsequent focus/scroll stays with the operator
  const onKey=(event:KeyboardEvent<HTMLButtonElement>,i:number)=>{
    const next=distributionMove({row:Math.floor(i/24),col:i%24},event.key,data.days,24,event.ctrlKey||event.metaKey);
    if(!next)return;
    event.preventDefault();
    const j=next.row*24+next.col;
    setIndex(j);buttons.current.get(j)?.focus();
  };
  const selected=data.cells[index];
  const selectedStart=Date.parse(data.start)+index*3_600_000;
  const localStart=localHourStartLabel(selectedStart);
  const bands=heatmapBands(peak,scale);
  const formatBand=(range:[number,number]|null)=> range===null?(zh?"空":"N/A"):range[0]===range[1]?String(range[0]):range[1]===Infinity?range[0]+"+":range.join("–");
  return <>
    <p className="mt-2 text-xs text-muted">{zh?"点击格子或方向键查看精确数值；可横向滚动查看全天。":"Select cells or use arrow keys for exact values; scroll horizontally for every hour."}</p>
    <div ref={viewport} className="activity-scroll relative min-w-0 max-w-full overflow-x-auto rounded-sm" tabIndex={0} role="region" aria-label={zh?"按 UTC 日期与小时排列，可横向滚动":"UTC date and hour grid, horizontally scrollable"}>
      <table className="activity-heatmap-table" data-testid="heatmap-grid">
        <caption className="sr-only">{zh?"按 UTC 小时的实际记录，未来时段不计数。":"Recorded activity per UTC hour; future hours have no counts."}</caption>
        <thead><tr><th scope="col">{zh?"日期":"Date"}</th>{Array.from({length:24},(_,h)=><th key={h} scope="col" className="text-center">{String(h).padStart(2,"0")}</th>)}</tr></thead>
        <tbody>{Array.from({length:data.days},(_,d)=>{
          const date=new Date(Date.parse(data.start)+d*86_400_000).toISOString().slice(0,10);
          return <tr key={date}><th scope="row" title={date}><time dateTime={date}>{date.slice(5)}{d===data.days-1?"*":""}</time></th>{data.cells.slice(d*24,d*24+24).map((cell,h)=>{
            const i=d*24+h, n=cell?.[metric]??0;
            const active=i===index;
            return <td key={h} data-hour-commits={cell?.commits??undefined} data-hour-operations={cell?.operations??undefined} className="p-0">
              <button type="button" className={`activity-heatmap-cell block w-full min-w-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${active?"ring-2 ring-inset ring-text":""}`}
                ref={element=>{if(element)buttons.current.set(i,element);else buttons.current.delete(i);}}
                data-testid={`hour-cell-${d}-${h}`} tabIndex={active?0:-1} aria-pressed={active} aria-label={label(i)} title={label(i)}
                data-level={cell===null?"future":heatmapLevel(n,peak,scale)}
                onFocus={()=>setIndex(i)} onClick={()=>setIndex(i)} onKeyDown={event=>onKey(event,i)}>{cell===null?"–":n===0?"·":showValues?n>99?"99+":n:null}</button>
            </td>;
          })}</tr>;
        })}</tbody>
      </table>
    </div>
    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
      <div className="flex flex-wrap items-center gap-0.5" aria-label={zh?"热度图例":"Heatmap legend"}>
        {bands.map((range,i)=><span key={i} title={formatBand(range)} className="flex min-w-12 flex-col items-center gap-1"><span aria-hidden="true" data-level={i} className={`activity-heatmap-cell block h-2 w-full rounded-none ${range===null?"opacity-30":""}`}/>{formatBand(range)}</span>)}
        {scale!=="fixed"&&<span className="ml-1">{zh?"当前窗口峰值":"Window peak"}: {peak.toLocaleString()}</span>}
        <span className="ml-2 flex items-center gap-1"><span aria-hidden="true" data-level="future" className="activity-heatmap-cell inline-block h-3 w-3 rounded-sm"/>{zh?"未来":"Future"}</span>
      </div>
      <span>{zh?"采样":"As of"} {data.asOf.slice(0,16).replace("T"," ")} UTC</span>
    </div>
    <div data-testid="hour-detail" aria-live="polite" aria-atomic="true" className="mt-2 grid grid-cols-1 gap-2 rounded-sm border border-line/60 bg-ink p-3 sm:grid-cols-3">
      <div className="min-w-0">
        <div className="text-xs text-muted">{zh?"选中时段（UTC 起点）":"Selected hour (UTC start)"}</div>
        <div data-testid="hour-detail-utc" className="mt-1 font-semibold break-words">{new Date(selectedStart).toISOString().slice(0,16).replace("T"," ")} UTC</div>
        {localStart && <div className="mt-1 break-words text-[12px] text-muted" data-testid="hour-detail-local">{zh?"本地时区起点：":"Local hour start: "}{localStart}</div>}
      </div>
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"提交数":"Commits"}</div><div className="mt-1 font-semibold tabular-nums">{selected?selected.commits.toLocaleString():zh?"未来":"Future"}</div></div>
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"记录操作数":"Ledger operations"}</div><div className="mt-1 font-semibold tabular-nums">{selected?selected.operations.toLocaleString():"—"}</div></div>
    </div>
  </>;
}

export default function ActivityHeatmapPanel({locale, revision}: {locale: Locale; revision: unknown}) {
  const zh = locale === "zh";
  const [days, setDays] = useState<HeatmapDays>(7);
  const [metric, setMetric] = useState<"commits" | "operations">("commits");
  const [refresh, setRefresh] = useState(0);
  const [scale,setScale]=useState<HeatmapScale>("log");
  const [showValues,setShowValues]=useState(true);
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

  return <div className="min-w-0 space-y-3"><section data-testid="overview-activity-heatmap" aria-labelledby="activity-heatmap-title" className="min-w-0 rounded-xl border border-line bg-panel p-4 sm:p-5">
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
        <label className="sr-only" htmlFor="heatmap-scale">{zh?"热度色阶":"Color scale"}</label>
        <select id="heatmap-scale" data-testid="heatmap-scale" value={scale} onChange={e=>setScale(e.target.value==="fixed"?"fixed":e.target.value==="relative"?"relative":"log")} className="min-h-11 rounded-md border border-line bg-ink px-3 text-sm text-text">
          <option value="log">{zh?"对数热度":"Logarithmic"}</option><option value="relative">{zh?"线性峰值":"Linear peak"}</option><option value="fixed">{zh?"固定色阶":"Fixed scale"}</option>
        </select>
        <button type="button" data-testid="heatmap-values" aria-pressed={showValues} onClick={()=>setShowValues(v=>!v)} className="min-h-11 rounded-md border border-line px-3 text-sm text-text hover:bg-ink" aria-label={zh?"显示格内数字":"Show cell values"}>{zh?"数字":"Values"}: {showValues?(zh?"开":"On"):(zh?"关":"Off")}</button>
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
      <HourGrid key={data.asOf+":"+data.days} data={data} metric={metric} zh={zh} scale={scale} peak={peak} showValues={showValues} />
      {total===0 && <p role="status" className="mt-3 text-sm text-muted">{zh?"本时间范围内没有记录到活动。":"No recorded activity in this time range."}</p>}
      {data.unplaced>0 && <p className="mt-3 text-sm text-muted">{zh?`历史中有 ${data.unplaced} 条时间无法解析的提交未纳入统计。`:`${data.unplaced} commits in history have unreadable timestamps and are excluded.`}</p>}
      <p className="mt-2 text-xs text-muted">{zh?"提交数包含保留在日志中的回滚历史；操作数是提交下记录的操作，不等同于用户点击或模型调用。":"Commits include retained rollback history; operations count ledger operations, not clicks or model calls."}</p>
    </>}
  </section>
  {data && <div className="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)]">
    <DailyCharts data={data} zh={zh}/>
    <ActivityDistributionPanel locale={locale} days={days} revision={data.asOf} metric={metric} showValues={showValues}/>
  </div>}
  </div>;
}
