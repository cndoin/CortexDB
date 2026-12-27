"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { ChartNoAxesCombined, RefreshCw } from "lucide-react";
import type { Locale } from "./i18n";
import { parseActivityDistribution, type ActivityDistribution, type DistributionDays } from "./lib/activity-distribution";

const LEVELS = ["0", "1", "2–4", "5–9", "10–24", "25–99", "100–249", "250+"] as const;
/** Fixed count scale; colors retain their meaning when the date range changes. */
export function distributionLevel(count: number): number {
  return count === 0 ? 0 : count === 1 ? 1 : count <= 4 ? 2 : count <= 9 ? 3 : count <= 24 ? 4 : count <= 99 ? 5 : count <= 249 ? 6 : 7;
}

function bandLabel(min: number, max: number | null): string {
  return max === null ? `${min}+` : min === max ? `${min}` : `${min}–${max}`;
}

type Metric = "commits" | "operations";
type Position = { row: number; col: number };
export function distributionMove(position: Position, key: string, rows: number, columns: number, wholeGrid = false): Position | null {
  const {row,col} = position;
  switch (key) {
    case "ArrowLeft": return {row,col:Math.max(0,col-1)};
    case "ArrowRight": return {row,col:Math.min(columns-1,col+1)};
    case "ArrowUp": return {row:Math.max(0,row-1),col};
    case "ArrowDown": return {row:Math.min(rows-1,row+1),col};
    case "Home": return {row:wholeGrid?0:row,col:0};
    case "End": return {row:wholeGrid?rows-1:row,col:columns-1};
    default: return null;
  }
}

/** One tabbable grid cell, with arrow navigation and a permanently visible exact-value readout. */
function DistributionGrid({ data, locale, metric, showValues }: { data: ActivityDistribution; locale: Locale; metric: Metric; showValues:boolean }) {
  const zh = locale === "zh";
  const gridId = useId();
  const descriptionId = useId();
  const detailId = useId();
  const [position,setPosition] = useState<Position>(() => {
    // Start on the current day's busiest band instead of a historical empty cell.
    const col = data.columns.length-1;
    let row = 0;
    for (let i=1;i<data.rows.length;i++) if (data.rows[i].cells[col][metric]>data.rows[row].cells[col][metric]) row=i;
    return {row,col};
  });
  const buttons = useRef<Map<string,HTMLButtonElement>>(new Map());
  const scroll = useRef<HTMLDivElement>(null);
  // On narrow screens a long window opens on the most recent dates, not the oldest.
  useEffect(()=>{if(scroll.current) scroll.current.scrollLeft=scroll.current.scrollWidth-scroll.current.clientWidth;},[]);
  const format = (n: number) => n.toLocaleString(zh?"zh-CN":"en-US");
  const {row,col} = position;
  const selected = data.rows[row].cells[col];
  const date = data.columns[col].day;
  const makeLabel = (r: number,c: number) => {
    const band = bandLabel(data.rows[r].min,data.rows[r].max);
    const {day,partial}=data.columns[c];
    const cell=data.rows[r].cells[c];
    return zh
      ? `${day} UTC${partial?"，今日未结束":""}；每次提交 ${band} 个操作；${format(cell.commits)} 条提交，${format(cell.operations)} 个操作`
      : `${day} UTC${partial?", partial day":""}; ${band} operations per commit; ${format(cell.commits)} commits, ${format(cell.operations)} operations`;
  };
  function onKey(event: KeyboardEvent<HTMLButtonElement>, r: number,c: number) {
    const next=distributionMove({row:r,col:c},event.key,data.rows.length,data.columns.length,event.ctrlKey||event.metaKey);
    if (!next) return;
    event.preventDefault();
    setPosition(next);
    buttons.current.get(`${next.row}:${next.col}`)?.focus();
  }
  return <>
    <div className="my-3 flex min-w-0 flex-wrap items-baseline justify-between gap-2 text-xs text-muted">
      <span id={descriptionId}>{zh?"纵轴：单次提交的记录操作数；横轴：UTC 日期。点击格子或使用方向键查看详情，可横向滚动。":"Rows: ledger operations per commit. Columns: UTC dates. Select a cell or use arrow keys for details. Scroll horizontally if needed."}</span>
      <span>{zh?"今日* 为进行中":"Today* is partial"}</span>
    </div>
    <div ref={scroll} role="region" aria-label={zh?"提交规模分布，可横向滚动":"Commit size distribution, horizontally scrollable"} className="activity-scroll relative min-w-0 max-w-full overflow-x-auto rounded-md">
      <table id={gridId} className="activity-distribution-table w-full table-auto border-separate border-spacing-1 text-xs tabular-nums" aria-describedby={descriptionId} data-testid="activity-distribution-grid">
        <caption className="sr-only">{zh?"提交规模分布：每格提供提交数与操作数":"Commit size distribution: each cell provides commit and operation counts"}</caption>
        <thead><tr>
          <th scope="col" className="sticky left-0 z-10 min-w-[84px] bg-panel pr-2 text-left font-medium text-muted">{zh?"操作/提交":"Ops/commit"}</th>
          {data.columns.map(({day,partial})=><th key={day} scope="col" className="min-w-[34px] whitespace-nowrap px-0.5 text-center font-medium text-muted">
            <time dateTime={day} title={`${day} UTC${partial?" (partial)":""}`}>{day.slice(5)}{partial&&<span className="text-accent" aria-hidden="true">*</span>}</time>
            {partial&&<span className="sr-only"> {zh?"未结束":"partial"}</span>}
          </th>)}
        </tr></thead>
        <tbody>{data.rows.map(({min,max,cells},r)=><tr key={min}>
          <th scope="row" className="sticky left-0 z-10 bg-panel pr-2 text-left font-semibold text-text">{bandLabel(min,max)}</th>
          {cells.map((cell,c)=>{
            const n=cell[metric],active=r===row&&c===col,key=`${r}:${c}`;
            const label=makeLabel(r,c);
            return <td key={key} className="p-0" data-distribution-commits={cell.commits} data-distribution-operations={cell.operations}>
              <button type="button" ref={element=>{if(element) buttons.current.set(key,element);else buttons.current.delete(key);}}
                tabIndex={active?0:-1} aria-pressed={active} aria-label={label} aria-describedby={active?detailId:undefined}
                data-level={distributionLevel(n)} data-testid={`distribution-cell-${r}-${c}`} title={label}
                onFocus={()=>setPosition({row:r,col:c})} onClick={()=>setPosition({row:r,col:c})} onKeyDown={e=>onKey(e,r,c)}
                className={`activity-heatmap-cell relative flex h-8 w-full min-w-[34px] items-center justify-center px-1 outline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${active?"ring-2 ring-inset ring-text":""}`}>
                <span aria-hidden="true">{n===0?"·":showValues?n>999?"999+":n:null}</span>
              </button>
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-muted" aria-label={zh?"本图计数色阶":"Distribution count scale"}>
      <span className="mr-1">{metric==="commits"?(zh?"提交数":"Commits"):(zh?"操作数":"Operations")}</span>
      {LEVELS.map((level,i)=><span key={level} className="flex min-w-9 flex-col items-center gap-1"><span aria-hidden="true" data-level={i} className="activity-heatmap-cell block h-2 w-full rounded-none"/>{level}</span>)}
    </div>
    <div id={detailId} aria-live="polite" aria-atomic="true" data-testid="distribution-detail" className="mt-3 grid grid-cols-2 gap-2 rounded-lg border border-line/60 bg-ink p-3 sm:grid-cols-4">
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"UTC 日期":"UTC date"}</div><div className="mt-1 break-words font-semibold text-text">{date}{data.columns[col].partial?"*":""}</div></div>
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"操作/提交":"Ops/commit"}</div><div className="mt-1 font-semibold tabular-nums text-text">{bandLabel(data.rows[row].min,data.rows[row].max)}</div></div>
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"提交数":"Commits"}</div><div className="mt-1 break-words font-semibold tabular-nums text-text">{format(selected.commits)}</div></div>
      <div className="min-w-0"><div className="text-xs text-muted">{zh?"记录操作数":"Ledger operations"}</div><div className="mt-1 break-words font-semibold tabular-nums text-text">{format(selected.operations)}</div></div>
    </div>
  </>;
}

type State = {kind:"loading"|"error";days:DistributionDays;revision:unknown;refresh:number}|{kind:"ready";days:DistributionDays;revision:unknown;refresh:number;data:ActivityDistribution};
export default function ActivityDistributionPanel({locale,days,revision,metric="commits",showValues=true}: {locale:Locale;days:DistributionDays;revision:unknown;metric?:Metric;showValues?:boolean}) {
  const zh=locale==="zh";
  const headingId=useId();
  const [refresh,setRefresh]=useState(0);
  const [state,setState]=useState<State>({kind:"loading",days,revision,refresh});
  useEffect(()=>{
    const controller=new AbortController();
    setState({kind:"loading",days,revision,refresh});
    void (async()=>{
      try {
        const res=await fetch(`/api/activity-distribution?days=${days}`,{cache:"no-store",signal:controller.signal});
        if(!res.ok) throw new Error("Distribution unavailable");
        const data=parseActivityDistribution(await res.json(),days);
        if (!data) throw new Error("Invalid distribution data");
        if(!controller.signal.aborted) setState({kind:"ready",days,revision,refresh,data});
      } catch {
        if(!controller.signal.aborted) setState({kind:"error",days,revision,refresh});
      }
    })();
    return ()=>controller.abort();
  },[days,revision,refresh]);
  const matching=state.days===days&&Object.is(state.revision,revision)&&state.refresh===refresh;
  const data=matching&&state.kind==="ready"?state.data:null;
  const format=(n:number)=>n.toLocaleString(zh?"zh-CN":"en-US");
  return <section className="dashboard-tile min-w-0 rounded-lg border border-line/60 p-3 sm:p-4" aria-labelledby={headingId} data-testid="activity-distribution-panel">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 id={headingId} className="flex items-center gap-2 text-sm font-semibold text-text"><ChartNoAxesCombined size={17} className="shrink-0 text-accent" aria-hidden="true"/>{zh?"提交规模分布":"Commit size distribution"}</h3>
        <p className="mt-1 text-xs text-muted">{zh?"区分零操作、小批量与大批量提交，直接统计持久化日志。":"Distinguish zero-operation, small and bulk commits from the persisted ledger."}</p>
      </div>
      <button type="button" onClick={()=>setRefresh(n=>n+1)} className="flex min-h-9 items-center gap-1.5 rounded-md border border-line px-2.5 text-xs text-text hover:bg-ink" data-testid="distribution-refresh" aria-label={zh?"刷新提交规模分布":"Refresh commit size distribution"}><RefreshCw size={14} aria-hidden="true"/>{zh?"刷新":"Refresh"}</button>
    </div>
    {matching&&state.kind==="error"?<p role="alert" className="mt-3 text-sm text-muted" data-testid="distribution-error">{zh?"提交规模数据不可用，请重试。":"Commit distribution unavailable. Refresh to retry."}</p>:
      !data?<p role="status" className="mt-3 text-sm text-muted">{zh?"正在读取提交规模…":"Loading commit distribution…"}</p>:<>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2 text-sm tabular-nums text-text">
          <span><strong>{format(data.totals.commits)}</strong> {zh?"条纳入提交":"included commits"}</span>
          <span><strong>{format(data.totals.operations)}</strong> {zh?"个记录操作":"ledger operations"}</span>
          <span className="text-muted">{zh?"全日志":"Full ledger"}: {format(data.ledgerCommits)}</span>
        </div>
        <DistributionGrid key={`${data.asOf}:${data.days}`} data={data} locale={locale} metric={metric} showValues={showValues}/>
        {data.totals.commits===0&&<p role="status" className="mt-3 text-sm text-muted">{zh?"本时间范围无可纳入的提交。":"No eligible commits in this window."}</p>}
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label={zh?"未纳入提交数":"Excluded commit counts"}>
          <span>{zh?"早于范围":"Before window"}: <strong className="tabular-nums text-text">{format(data.excluded.beforeWindow)}</strong></span>
          <span>{zh?"未来时间":"Future-dated"}: <strong className="tabular-nums text-text">{format(data.excluded.future)}</strong></span>
          <span>{zh?"无效或无明确时区":"Invalid or ambiguous timestamp"}: <strong className="tabular-nums text-text">{format(data.excluded.malformed)}</strong></span>
          <span>{zh?"采样":"As of"} <time dateTime={data.asOf}>{data.asOf.slice(0,19).replace("T"," ")} UTC</time></span>
        </div>
        <p className="mt-2 text-xs text-muted">{zh?"包含回滚历史；格子按实际记录计数，非模型调用或用户点击。今日只统计采样时刻以前。":"Includes retained rollback history; counts are ledger records, not model calls or clicks. Today's counts stop at the sampling time."}</p>
      </>}
  </section>;
}
