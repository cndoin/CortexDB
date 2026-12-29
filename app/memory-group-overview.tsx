"use client";

import {useState} from "react";
import {ArrowLeftRight, Network} from "lucide-react";
import {agentLabel,createMembershipOverview,memoryManual,memoryTargets,sharedSpaces,
  type AgentId,type MemoryDraft,type MemoryGroupStatus,type MemoryOverlapRelation} from "./memory-group-model";
import type {Locale} from "./i18n";

export default function MemoryGroupOverview({locale,draft,status,agents}:{locale:Locale;draft:MemoryDraft;status:MemoryGroupStatus|null;agents?:readonly AgentId[]}){
  const zh=locale==="zh";
  const summary=createMembershipOverview(draft,status);
  const [left,setLeft]=useState<AgentId>("codex");
  const [right,setRight]=useState<AgentId>("claude-code");
  const spaces=sharedSpaces(summary,left,right);
  const targets=agents?memoryTargets.filter(([id])=>agents.includes(id)):memoryTargets;
  function flow(leftReader:boolean,rightReader:boolean) {
    if(leftReader&&rightReader)return zh?"双方只能读取已有记忆":"Both can only read existing memory";
    if(!leftReader&&!rightReader)return zh?"双方均可读写":"Both can read and write";
    const writer=agentLabel(leftReader?right:left),reader=agentLabel(leftReader?left:right);
    return zh?`${writer} 写入 → ${reader} 可读`:`${writer} writes → ${reader} can read`;
  }
  const role=(reader:boolean)=>reader?(zh?"只读":"Read only"):(zh?"读写":"Read & write");
  function chip(item:MemoryOverlapRelation){
    const labels:string[]=[];
    if(item.actualAccess)labels.push(role(item.actualAccess==="read-only"));
    else if(item.actual)labels.push(zh?"需核对":"Check profile");
    if(item.planned==="leave")labels.push(zh?"拟退出":"Leave");
    else if(item.plannedAccess)labels.push((zh?"拟":"Plan ")+role(item.plannedAccess==="read-only"));
    return <span className="mg-chip" key={item.group}><b>{item.group}</b> {labels.join(" → ")}</span>;
  }
  return <div data-testid="memory-overlap-overview" className="mg-card">
    <div className="mg-row">
      <h3><Network size={17} aria-hidden="true"/>{zh?"交叉记忆":"Shared access"}</h3>
      <span className="mg-subtle">{zh?"跨组成员":"Multi-group members"} {status?summary.overlaps:"—"} → <b data-testid="memory-planned-overlaps">{summary.plannedOverlaps}</b></span>
    </div>
    <div className="mg-pair">
      <select aria-label={zh?"第一个 Agent":"First Agent"} value={left} onChange={e=>setLeft(e.target.value as AgentId)}>
        {targets.map(([id,label])=><option key={id} value={id} disabled={right===id}>{label}</option>)}
      </select>
      <ArrowLeftRight size={17} aria-hidden="true"/>
      <select aria-label={zh?"第二个 Agent":"Second Agent"} value={right} onChange={e=>setRight(e.target.value as AgentId)}>
        {targets.map(([id,label])=><option key={id} value={id} disabled={left===id}>{label}</option>)}
      </select>
    </div>
    <div role="status" data-testid="memory-pair-result" className="mg-note">
      {!spaces.length&&(zh?"当前快照和草稿里没有共同组。跨组成员不会让两个组自动互通。":"No shared group in this snapshot or draft. A third member does not automatically connect groups.")}
      {spaces.map(space=><div key={space.group} className="mg-pair-line">
        <strong>{space.group}</strong>
        <span>{space.current?(space.planned?(zh?"已有共同组":"Existing"):(zh?"计划断开":"Leaving")):(zh?"计划共享":"Planned")}</span>
        {space.planned&&<span>{agentLabel(left)} {role(space.from==="read-only")} · {agentLabel(right)} {role(space.to==="read-only")}</span>}
        {space.planned&&<span className="mg-flow" data-testid="memory-pair-flow">{flow(space.from==="read-only",space.to==="read-only")}</span>}
        {space.manual&&<span>{zh?"需手动接入":"Manual setup"}</span>}
      </div>)}
    </div>
    {summary.rows.length>0&&<ul className="mg-relations">{summary.rows.map(row=>
      <li key={row.agent} data-testid={"memory-overlap-"+row.agent}>
        <strong>{agentLabel(row.agent)}{memoryManual.has(row.agent)&&<span className="mg-manual">{zh?"手动未核":"Manual · unverified"}</span>}</strong>
        <div>{row.groups.slice(0,5).map(chip)}{row.groups.length>5&&<details>
          <summary>+ {row.groups.length-5}</summary>{row.groups.slice(5).map(chip)}
        </details>}</div>
      </li>
    )}</ul>}
    <p className="mg-hint">{zh?"按配置和草稿推算。组间不复制记忆，跨组成员仍可主动转述。":"Projection from profiles and drafts. No automatic copying. A member of two groups can relay information."}</p>
  </div>;
}
