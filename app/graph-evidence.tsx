"use client";

import type {Copy} from "./inspector-copy";

import { ArrowUpRight, BookOpenText, History, ListFilter, X } from "lucide-react";
import type {RelationshipFilter} from "./lib/graph-page";

export interface GraphCounts {
  total:number;matching:number;
  kind:Record<string,number>;state:Record<string,number>;direction:Record<string,number>;year:Record<string,number>;
}
export interface GraphSource {
  recorded:string;from:string;until:string|null;authority:string;author:string|null;originalAuthor:string|null;
  displayAt:string|null;copiedAt:string|null;previous:string|null;paused:boolean;
  guardrail:boolean;commit:number;conversation:boolean;
}
export interface GraphRun {
  retrieval?:{query:string;ranked:{id:string;position:number;via:string}[];seeds:{id:string}[];redirects:{from:string;to:string}[]}|null;
  compilation?:{query:string;ids:string[];omitted:string[]}|null;
}

export function stateLabel(state:string,zh:boolean,ix:Copy){
  switch(state){
    case "current":return zh?"当前有效":ix("Current");
    case "invalidated":return zh?"已失效":ix("Invalidated");
    case "expired":return zh?"已到期":ix("Expired");
    case "archived":return zh?"已归档":ix("Archived");
    case "future":return zh?"待生效":ix("Scheduled");
    case "paused":return zh?"暂停检索":ix("Paused");
    case "scoped":return zh?"仅限任务":ix("Task only");
    default:return state;
  }
}
export function relationLabel(kind:string,zh:boolean,ix:Copy){
  switch(kind){
    case "REPLACED_BY":return zh?"被替代":ix("Replaced by");
    case "SUPPORTS":return zh?"支持":ix("Supports");
    case "CAUSED_BY":return zh?"由此引起":ix("Caused by");
    case "CONSTRAINED_BY":return zh?"受约束":ix("Constrained by");
    default:return kind;
  }
}
export function ConnectionFilters({counts,filter,update,zh,ix}:{ix:Copy;counts:GraphCounts;filter:RelationshipFilter;update:(filter:RelationshipFilter)=>void;zh:boolean}){
  const groups=[
    ["kind",zh?"关系":ix("Relationship")],["direction",zh?"方向":ix("Direction")],
    ["state",zh?"相邻记忆":ix("Connected memory")],["year",zh?"生效年份":ix("Start year")]
  ] as const;
  return <div className="ix-rel-filters" data-testid="relationship-filters">
    <b><ListFilter size={15}/><span role="status">{counts.matching} / {counts.total}</span></b>
    {groups.map(([field,title])=>{
      const values=Object.keys(counts[field]);
      if(field==="year"&&values.length<2&&!filter.year)return null;
      return <label key={field}>
        <span>{title}</span>
        <select aria-label={title} value={filter[field]??""} onChange={event=>{
          const updated={...filter,[field]:event.target.value};
          if(!event.target.value)delete updated[field];
          update(updated);
        }}>
          <option value="">{zh?"全部":ix("All")} · {counts.total}</option>
          {values.sort().map(value=><option key={value} value={value}>
            {field==="kind"?relationLabel(value,zh,ix):field==="direction"?value==="out"?(zh?"传出":ix("Outgoing")):(zh?"传入":ix("Incoming")):
              field==="state"?stateLabel(value,zh,ix):value} · {counts[field][value]}
          </option>)}
        </select>
      </label>;
    })}
    {!!Object.keys(filter).length&&<button type="button" onClick={()=>update({})} aria-label={zh?"清除关系筛选":ix("Clear relationship filters")}><X size={17}/></button>}
  </div>;
}
function format(iso:string){
  const date=new Date(iso);
  return Number.isFinite(+date)?date.toLocaleString(document.documentElement.lang||undefined,{dateStyle:"medium",timeStyle:"short"}):iso;
}

export function GraphEvidence({zh,id,source,run,select,open,group,ix}:{ix:Copy;zh:boolean;id:string;source:GraphSource;run?:GraphRun;
  select:(id:string)=>void;open?:(id:string)=>void;group?:string|null}){
  const {retrieval:r,compilation:c}=run??{};
  const hit=r?.ranked.find(item=>item.id===id);
  const seed=r?.seeds.some(item=>item.id===id);
  const outcome=c?.ids.includes(id)?(zh?"已写入上下文":ix("Included in context"))
    :c?.omitted.includes(id)?(zh?"已省略":ix("Omitted")):(zh?"未纳入":ix("Not included"));
  const sourceTitle=source.copiedAt?(zh?"转发的副本":ix("Forwarded copy")):source.guardrail?(zh?"约束":ix("Guardrail")):
    source.previous?(zh?"修正版本":ix("Correction")):source.displayAt?(zh?"导入的对话":ix("Imported transcript")):
    source.author==="me"?(zh?"我的消息":ix("My message")):source.authority==="USER_STATED"?(zh?"用户陈述":ix("User statement")):
    source.authority==="AI_INFERRED"?(zh?"推断记录":ix("Inferred record")):source.authority;
  return <div className="ix-evidence" data-testid="graph-evidence">
    <div className="ix-proof-head"><b><BookOpenText size={16}/>{zh?"记忆来源":ix("Memory source")}</b>
      <span>{sourceTitle}{source.author&&source.author!=="me"&&" · "+source.author}</span>
      {!!source.commit&&<code>#{source.commit}</code>}
    </div>
    <dl>
      {source.originalAuthor&&<div><dt>{zh?"原始发言者":ix("Original speaker")}</dt><dd>{source.originalAuthor==="me"?(zh?"我":ix("Me")):source.originalAuthor}</dd></div>}
      <div><dt>{zh?"写入":ix("Recorded")}</dt><dd>{format(source.recorded)}</dd></div>
      <div><dt>{zh?"有效期":ix("Validity")}</dt><dd>{format(source.from)}{source.until?" → "+format(source.until):" → ∞"}</dd></div>
      {source.displayAt&&<div><dt>{zh?"原始时间":ix("Original time")}</dt><dd>{format(source.displayAt)}</dd></div>}
      <div><dt>{zh?"可见范围":ix("Scope")}</dt><dd>{group?"#"+group:(zh?"启动时选定的库":ix("Launch library"))}
        {source.paused&&(zh?" · 已暂停检索":" · Retrieval paused")}</dd></div>
    </dl>
    <div className="ix-proof-buttons">
      {source.previous&&<button onClick={()=>select(source.previous!)}><History size={15}/>{zh?"上一个版本":ix("Previous version")}</button>}
      {source.conversation&&open&&<button onClick={()=>open(id)}>{zh?"在对话中定位":ix("Open in conversation")}<ArrowUpRight size={15}/></button>}
    </div>
    {(r||c)&&<div className="ix-run" data-testid="graph-run">
      {r&&<div><small>{zh?"此页最近一次检索":ix("Last search in this tab")}</small><b>{r.query}</b>
        <span>{hit?"#"+hit.position+" · "+(seed?(zh?"直接命中":ix("Direct match")):hit.via):
          r.redirects.some(edge=>edge.from===id)?(zh?"已重定向至新版本":ix("Redirected to a newer version")):(zh?"未进入排名":ix("Outside ranked results"))}</span>
      </div>}
      {c&&<div><small>{zh?"此页最近一次编译":ix("Last compilation in this tab")}</small><b>{c.query}</b><span>{outcome}</span></div>}
      <small>{zh?"这些记录只反映检索和上下文编译。未追踪模型最终采用了哪些信息。":ix("This shows retrieval and compilation. Final model use is not tracked.")}</small>
    </div>}
  </div>;
}
