import {Network} from "lucide-react";
import {agentLabel,createMembershipOverview,memoryManual,type MemoryDraft,type MemoryGroupStatus,type MemoryOverlapRelation} from "./memory-group-model.js";
import type {Locale} from "./i18n.js";

export default function MemoryGroupOverview({locale,draft,status}:{locale:Locale;draft:MemoryDraft;status:MemoryGroupStatus|null}){
  const zh=locale==="zh";
  const summary=createMembershipOverview(draft,status);
  function chip(item:MemoryOverlapRelation,manual:boolean){
    const parts:string[]=[];
    if(item.actual==="matching")parts.push(zh?"已匹配":"Matching");
    else if(item.actual)parts.push(zh?({different:"不匹配",disabled:"已禁用",unreadable:"无法读取"}[item.actual]):item.actual);
    if(item.planned==="join")parts.push(zh?"计划加入":"Plan join");
    if(item.planned==="leave")parts.push(zh?"计划退出":"Plan leave");
    if(manual)parts.push(zh?"手动未核":"Manual · unverified");
    return <span key={item.group} className="inline-flex max-w-full flex-wrap items-center gap-1 rounded border border-line px-2 py-1 text-xs">
      <strong className="break-all">{item.group}</strong><span className="text-muted">{parts.join(" · ")}</span>
    </span>;
  }
  return <div data-testid="memory-overlap-overview" className="my-4 min-w-0 rounded-lg border border-line p-3">
    <h4 className="flex items-center gap-2 font-semibold"><Network size={18} aria-hidden="true"/>{zh?"交叉成员总览":"Overlapping group members"}</h4>
    <div className="mt-2 flex flex-wrap gap-2 text-xs">
      <span className="rounded border border-line px-2 py-1">{zh?`草稿 / 快照组 ${summary.groupCount}`:`${summary.groupCount} draft / snapshot groups`}</span>
      <span className="rounded border border-line px-2 py-1">{zh?`现有重叠 ${status?summary.overlaps:"未核验"}`:`Actual overlaps: ${status?summary.overlaps:"unverified"}`}</span>
      <span data-testid="memory-planned-overlaps" className="rounded border border-line px-2 py-1 font-semibold">{zh?`计划重叠 ${summary.plannedOverlaps}`:`Planned overlaps: ${summary.plannedOverlaps}`}</span>
    </div>
    <p className="mt-2 text-xs text-muted">{zh?"仅基于当前草稿和已读取的快照；计划并不代表已应用。重叠成员可主动转述其有权访问的组内容。":"Based only on the current draft and any imported/read snapshot. Plans are not applied. Overlapping members may actively relay content they are authorized to read."}</p>
    {summary.rows.length===0?<p className="mt-3 text-sm text-muted">{zh?"尚无计划操作或已匹配成员。":"No planned actions or matching members yet."}</p>:
      <ul className="mt-3 space-y-2">
        {summary.rows.map(row=><li key={row.agent} data-testid={`memory-overlap-${row.agent}`} className="flex min-w-0 flex-col gap-1 rounded border border-line p-2 sm:flex-row sm:items-start">
          <span className="min-w-28 text-sm font-semibold">{agentLabel(row.agent)}</span>
          <div className="min-w-0 flex-1"><div className="flex flex-wrap gap-1">{row.groups.slice(0,6).map(item=>chip(item,memoryManual.has(row.agent)))}</div>
            {row.groups.length>6&&<details className="mt-1 text-xs"><summary className="cursor-pointer">{zh?`其余 ${row.groups.length-6} 组`:`${row.groups.length-6} more groups`}</summary><div className="mt-1 flex flex-wrap gap-1">{row.groups.slice(6).map(item=>chip(item,memoryManual.has(row.agent)))}</div></details>}
          </div>
        </li>)}
      </ul>}
  </div>;
}
