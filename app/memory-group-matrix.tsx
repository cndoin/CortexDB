"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, Search, X, Users, Undo2 } from "lucide-react";
import { findAgent } from "./studio/spaces";
import { agentLabel, choiceFor, groupOperations, memoryManual, memoryTargets,
  type GroupDraft, type MemoryGroupStatus, type AgentId, type MemberChoice } from "./memory-group-model";

type Props = {
  zh:boolean;
  groups:GroupDraft[];
  active:string;
  status:MemoryGroupStatus|null;
  select:(name:string)=>void;
  remove:(name:string)=>void;
  change:(name:string,id:AgentId,value:MemberChoice)=>void;
  undo:()=>void;
  canUndo:boolean;
};

export function MemoryGroupMatrix({zh,groups,active,status,select,remove,change,undo,canUndo}:Props) {
  const [query,setQuery]=useState("");
  const [relevant,setRelevant]=useState(false);
  const [expanded,setExpanded]=useState(true);
  const [single,setSingle]=useState(false);
  const current=groups.find(g=>g.name===active)??groups[0];
  if(!current)return null;
  const inventory=new Map(status?.groups.map(g=>[g.name,g]));
  const match=(group:GroupDraft,id:AgentId)=>inventory.get(group.name)?.members.find(m=>m.agent===id);
  // Bound the DOM even for a full 50-group plan. Keep the selected group
  // reachable on narrow screens without reordering a field during edits.
  const page=Math.floor(groups.indexOf(current)/3);
  const visible=single?[current]:groups.slice(page*3,page*3+3);
  const filtered=memoryTargets.filter(([id,label])=>
    (!relevant||visible.some(g=>choiceFor(g,id)!=="none"||match(g,id)))&&
    findAgent([id,label],query));
  const reset=()=>{setQuery("");setRelevant(false);setExpanded(true);};
  return <>
    <div className="mg-tabs">
      {groups.map(group=><div key={group.name} data-current={group.name===active}>
        <button type="button" aria-pressed={group.name===active} aria-label={(zh?"编辑组 ":"Edit group ")+group.name}
          onClick={()=>{select(group.name);reset();}}>
          <Users size={14} aria-hidden="true"/>{group.name}
          <span>{groupOperations(group).length}</span>
        </button>
        <button type="button" title={zh?"仅移除草稿，保留注册":"Remove draft only, keep registrations"}
          aria-label={(zh?"移除草稿 ":"Remove draft ")+group.name} onClick={()=>remove(group.name)}><X size={14} aria-hidden="true"/></button>
      </div>)}
    </div>
    <div className="mg-tools">
      <label className="mg-search"><Search aria-hidden="true" size={15}/>
        <input type="search" data-testid="memory-filter-agents" value={query} aria-label={zh?"筛选 Agent":"Filter Agents"}
          placeholder={zh?"搜索 Agent":"Find an Agent"} onChange={e=>{setQuery(e.target.value);setExpanded(true);}}/>
      </label>
      <label><input type="checkbox" data-testid="memory-only-relevant" checked={relevant}
        onChange={e=>{setRelevant(e.target.checked);setExpanded(true);}}/>{zh?"只看成员与变更":"Members & changes"}</label>
      <button type="button" aria-label={zh?"重置筛选":"Reset filter"} onClick={reset}>{zh?"重置":"Reset"}</button>
      {groups.length>1&&<button type="button" className="mg-wide" aria-pressed={single} onClick={()=>setSingle(!single)}>
        {single?(zh?"对比项目":"Compare groups"):(zh?"只看当前组":"Focus group")}
      </button>}
      <button type="button" onClick={undo} disabled={!canUndo}><Undo2 aria-hidden="true" size={14}/>{zh?"撤销":"Undo"}</button>
      <button type="button" aria-expanded={expanded} aria-controls="memory-group-agent-list" onClick={()=>setExpanded(!expanded)}
        aria-label={expanded?(zh?"收起成员列表":"Collapse member list"):(zh?"展开成员列表":"Expand member list")}>
        {expanded?<ChevronUp size={16}/>:<ChevronDown size={16}/>}
      </button>
    </div>
    <div id="memory-group-agent-list" hidden={!expanded} className="mg-table-container" tabIndex={0}
      role="region" aria-label={zh?"共享组权限表":"Group permissions table"}>
      <table className="mg-table">
        <caption className="sr-only">{zh?"按 Agent 和项目选择记忆权限，选项只更新草稿":"Agent permissions by project. Selections edit the draft."}</caption>
        <thead><tr>
          <th scope="col">Agent <span className="mg-subtle">{filtered.length} / {memoryTargets.length}</span></th>
          {visible.map(g=><th key={g.name} scope="col" data-active={g===current}>{g.name}
            <span className="mg-subtle">{inventory.get(g.name)?.local_store==="present"?(zh?"已有库":"Existing store"):
              inventory.get(g.name)?.local_store==="unsafe"?(zh?"路径异常":"Unsafe"):
              (zh?"草稿":"Draft")}</span></th>)}
        </tr></thead>
        <tbody>
          {filtered.map(([id,label])=><tr key={id}>
            <th scope="row">{label}
              {memoryManual.has(id)&&<span className="mg-manual">{zh?"手动":"Manual"}</span>}
            </th>
            {visible.map(g=>{
              const actual=match(g,id);
              const choice=choiceFor(g,id);
              const reader=actual?.state==="matching"&&actual.access==="read-only";
              const conflict=actual&&actual.state!=="matching";
              const currentLabel=actual?.state==="matching"?(reader?(zh?"只读":"Read only"):(zh?"读写":"Read & write")):
                conflict?(zh?"待核对":"Check profile"):status?(zh?"未列出":"Not listed"):(zh?"未核验":"Unknown");
              const changed=choice!=="none";
              const promote=reader||choice==="writer";
              return <td key={g.name} data-active={g===current} data-role={choice}>
                <label>
                  <select aria-label={zh?g.name+" "+label+" 操作":g.name+" "+label+" action"} value={choice}
                    aria-description={(zh?"原状态 · ":"Prior · ")+currentLabel}
                    title={(zh?"原状态 · ":"Prior · ")+currentLabel}
                    onChange={event=>change(g.name,id,event.target.value as MemberChoice)}>
                    <option value="none">{zh?"保持不变":"No change"}</option>
                    <option value="reader">{zh?"只读":"Read only"}</option>
                    {(!promote||choice==="join")&&<option value="join">{zh?"读写":"Read & write"}</option>}
                    {promote&&<option value="writer">{zh?"允许写入":"Grant write"}</option>}
                    <option value="leave">{zh?"退出组":"Leave group"}</option>
                  </select>
                  {(changed||actual)&&<span className="mg-from">{changed?(zh?"原状态 · ":"Prior · "):(zh?"当前 · ":"Current · ")}{currentLabel}</span>}
                </label>
              </td>;
            })}
          </tr>)}
        </tbody>
      </table>
      {!filtered.length&&<p className="p-4 text-muted">{zh?"没有匹配的 Agent，试试重置筛选。":"No matching Agents. Try resetting the filters."}</p>}
    </div>
    <p className="mg-hint">{zh?"选择权限只更新草稿。读写允许修正及删除，退出仅移除注册。小屏点击组名切换项目。":"Selections edit a draft. Writers can correct and delete. Leaving only removes the registration. On small screens select a group above."}</p>
  </>;
}

export function PlanSummary({groups,status,zh,cancel}:{groups:GroupDraft[];status:MemoryGroupStatus|null;zh:boolean;cancel:(group:string,id:AgentId)=>void}) {
  const ops=groups.flatMap(groupOperations);
  const manual=ops.filter(op=>memoryManual.has(op.target)).length;
  const waiting=groups.filter(g=>g.readers?.length&&status?.groups.find(item=>item.name===g.name)?.local_store!=="present");
  return <div className="mg-card mg-plan" data-testid="memory-plan-summary">
    <div className="mg-row"><h3>{zh?"待处理变更":"Pending changes"}</h3><b className="mg-number">{ops.length}</b></div>
    <p className="mg-hint" role="status">{zh?`本机配置 ${ops.length-manual} 项 · 手动处理 ${manual} 项`:`${ops.length-manual} local · ${manual} manual`}</p>
    {ops.length>0?<ul>{ops.map(op=>{
      const actual=status?.groups.find(g=>g.name===op.group)?.members.find(m=>m.agent===op.target);
      const before=actual?.state==="matching"?(actual.access==="read-only"?(zh?"只读":"Read only"):(zh?"读写":"Read & write")):
        actual?(zh?"需核对":"Check profile"):status?(zh?"未列出":"Unlisted"):(zh?"未核验":"Unknown");
      const after=op.action==="leave"?(zh?"退出":"Leave"):op.access==="read-only"?(zh?"只读":"Read only"):(zh?"读写":"Read & write");
      return <li key={op.group+":"+op.target}>
        <div><strong>{agentLabel(op.target)}</strong> <span className="mg-subtle">{op.group}</span>
          <div>{before} → <strong data-access={op.access??op.action}>{after}</strong>
            {memoryManual.has(op.target)&&<span className="mg-manual">{zh?"手动":"Manual"}</span>}</div>
        </div>
        <button type="button" className="mg-remove" aria-label={(zh?"取消变更 ":"Cancel change ")+op.group+" "+agentLabel(op.target)}
          onClick={()=>cancel(op.group,op.target)}><X size={15}/></button>
      </li>;
    })}</ul>:<p className="mg-note">{zh?"选择成员权限后，可在这里逐项核对变更。":"Choose member access to review each change here."}</p>}
    {waiting.length>0&&<p className="mg-note" data-testid="memory-reader-wait">{zh?"以下组尚未确认建库。请先用读写成员打开，再接入只读成员。":"Readers need a writer to initialize these stores first. "} {waiting.map(g=>g.name).join(", ")}</p>}
  </div>;
}
