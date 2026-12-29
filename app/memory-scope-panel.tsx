"use client";

import { useEffect, useState } from "react";
import { Lock, Users, Copy, Check, Plus, Layers, ShieldCheck, Download } from "lucide-react";
import type { Locale } from "./i18n.js";
import MemoryGroupLocalManager from "./memory-group-local-manager";
import MemoryGroupOverview from "./memory-group-overview";
import { isValidAgentGroupName } from "../src/cli/memory-group-name.js";
import {
  agentLabel, createMemoryCommands, createMemoryBatchPlan, initialDraft, MAX_GROUPS, MAX_BATCH_OPERATIONS, MEMORY_DRAFT_KEY, memoryManual, memoryPrivateManual, memoryTargets,
  parseMemoryDraft, parseMemoryStatus, type AgentId, type GroupDraft, type MemoryDraft, type MemoryGroupStatus,
} from "./memory-group-model.js";

const buttonClass = "inline-flex min-h-10 items-center gap-2 rounded border border-line px-3 py-2 text-sm disabled:opacity-40";
type Action = "none" | "join" | "leave";

function statusLabel(state:string,zh:boolean) {
  if(!zh) return ({matching:"Matching",different:"Different",disabled:"Disabled",unreadable:"Unreadable",present:"Present",absent:"Absent",manual:"Manual",unsafe:"Unsafe"} as Record<string,string>)[state] ?? state;
  return ({matching:"匹配",different:"不匹配",disabled:"已禁用",unreadable:"无法读取",present:"存在",absent:"未发现",manual:"手动",unsafe:"不安全"} as Record<string,string>)[state] ?? state;
}

function CommandBox({kind,title,label,value,disabled=false,zh}:{
  kind:string;title:string;label:string;value:string;disabled?:boolean;zh:boolean;
}) {
  const [copy,setCopy] = useState<"idle"|"copied"|"failed">("idle");
  useEffect(()=>setCopy("idle"),[value,disabled]);
  const text=disabled?"":value;
  return <div>
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-semibold">{title}</h4>
      <button type="button" disabled={disabled||!text} className={buttonClass} aria-label={zh?`复制${label}`:`Copy ${label}`} onClick={async()=>{
        try{await navigator.clipboard.writeText(text);setCopy("copied");}catch{setCopy("failed");}
      }}>{copy==="copied"?<Check size={16} aria-hidden="true"/>:<Copy size={16} aria-hidden="true"/>}{copy==="copied"?(zh?"已复制":"Copied"):(zh?"复制":"Copy")}</button>
    </div>
    <textarea data-testid={`memory-${kind}`} aria-label={label} readOnly value={text} rows={Math.min(12,Math.max(2,text.split("\n").length))} className="w-full min-w-0 resize-y rounded border border-line bg-panel p-3 font-mono text-xs"/>
    <p role="status" className="text-sm text-muted">{copy==="failed"?(zh?"复制失败，可直接选择文本手动复制。":"Copy failed; select the text and copy manually."):""}</p>
  </div>;
}

/** Offline planner plus explicitly token-authorized local management. No implicit
 * configuration changes, chat scraping or persistence of imported status. */
export default function MemoryScopePanel({locale}:{locale:Locale}) {
  const zh=locale==="zh";
  const [mode,setMode]=useState<"private"|"groups">("private");
  const [draft,setDraft]=useState<MemoryDraft>(initialDraft);
  const [loaded,setLoaded]=useState(false);
  const [persistError,setPersistError]=useState(false);
  const [restoreError,setRestoreError]=useState(false);
  const [name,setName]=useState("");
  const [active,setActive]=useState("");
  const [agentFilter,setAgentFilter]=useState("");
  const [onlyRelevant,setOnlyRelevant]=useState(false);
  const [showMembers,setShowMembers]=useState(true);
  const [confirmed,setConfirmed]=useState(false);
  const [status,setStatus]=useState<MemoryGroupStatus|null>(null);
  const [statusSource,setStatusSource]=useState<"imported"|"local">("imported");
  const [statusText,setStatusText]=useState("");
  const [statusError,setStatusError]=useState(false);
  const [draftEvent,setDraftEvent]=useState("");

  useEffect(()=>{
    try { const raw=localStorage.getItem(MEMORY_DRAFT_KEY); if(raw){const saved=parseMemoryDraft(raw);if(saved){setDraft(saved);setActive(saved.groups[0]?.name??"");}else setRestoreError(true);} }
    catch {setPersistError(true);}
    setLoaded(true);
  },[]);
  useEffect(()=>{
    if(!loaded||restoreError)return;
    try{localStorage.setItem(MEMORY_DRAFT_KEY,JSON.stringify(draft));}catch{setPersistError(true);}
  },[draft,loaded,restoreError]);

  const selectedGroup=draft.groups.find(group=>group.name===active);
  const unsafeGroups=new Set(status?.groups.filter(group=>group.local_store==="unsafe").map(group=>group.name)??[]);
  const {preview,apply,inspect,probe,manualLeave,manualJoin}=createMemoryCommands(draft,mode,unsafeGroups,status);
  const batchPlan=createMemoryBatchPlan(draft);
  const batchReady=batchPlan.operations.length>0&&batchPlan.operations.length<=MAX_BATCH_OPERATIONS;
  const unsafeJoins=mode==="groups"&&draft.groups.some(group=>group.join.length>0&&status?.groups.some(actual=>actual.name===group.name&&actual.local_store==="unsafe"));
  const nameValid=isValidAgentGroupName(name);
  const duplicate=draft.groups.some(group=>group.name===name);
  const canAdd=nameValid&&!duplicate&&draft.groups.length<MAX_GROUPS;
  const actualGroup=status?.groups.find(group=>group.name===active);
  const visibleTargets=memoryTargets.filter(([id,label])=>{
    const relevant=selectedGroup?.join.includes(id)||selectedGroup?.leave.includes(id)||actualGroup?.members.some(member=>member.agent===id);
    return (!onlyRelevant||relevant)&&(!agentFilter.trim()||(`${id} ${label}`).toLowerCase().includes(agentFilter.trim().toLowerCase()));
  });
  function revise(next:(old:MemoryDraft)=>MemoryDraft) {
    setConfirmed(false);setDraft(next);
  }
  function addGroup(groupName:string) {
    if(!isValidAgentGroupName(groupName)||draft.groups.some(group=>group.name===groupName)||draft.groups.length>=MAX_GROUPS)return;
    revise(old=>({...old,groups:[...old.groups,{name:groupName,join:[],leave:[]}]}));setActive(groupName);setName("");setAgentFilter("");setOnlyRelevant(false);setShowMembers(true);
    setMode("groups");setDraftEvent(zh?"已添加本地草稿，尚未配置实际 Agent。":"Draft added; no Agent configuration changed.");
  }
  function removeGroup(groupName:string) {
    revise(old=>({...old,groups:old.groups.filter(group=>group.name!==groupName)}));
    if(active===groupName)setActive(draft.groups.find(group=>group.name!==groupName)?.name??"");
    setDraftEvent(zh?"已移除本地草稿，真实配置和数据库均未改变。":"Draft removed; actual configurations and databases are unchanged.");
  }
  function actionFor(group:GroupDraft,id:AgentId):Action {
    return group.join.includes(id)?"join":group.leave.includes(id)?"leave":"none";
  }
  function setAction(groupName:string,id:AgentId,action:Action) {
    revise(old=>({...old,groups:old.groups.map(group=>group.name===groupName?{
      ...group,
      join:[...group.join.filter(agent=>agent!==id),...(action==="join"?[id]:[])],
      leave:[...group.leave.filter(agent=>agent!==id),...(action==="leave"?[id]:[])],
    }:group)}));
  }
  function importStatus() {
    const parsed=parseMemoryStatus(statusText);
    if(!parsed){setStatusError(true);return;}
    setStatus(parsed);setStatusSource("imported");setStatusText("");setStatusError(false);setConfirmed(false);
  }

  return <section className="min-w-0 space-y-5" aria-label={zh?"Agent 记忆范围":"Agent memory scope"}>
    <div className="rounded-xl border border-line bg-panel p-4 sm:p-5">
      <div className="flex items-center gap-2"><ShieldCheck size={22} aria-hidden="true"/><h2 className="text-lg font-semibold">{zh?"Agent 记忆互通":"Agent memory sharing"}</h2></div>
      <p className="mt-2 text-sm text-muted">{zh?"默认独立。每个 Agent 保留原来的私有记忆；主动加入命名项目组才会额外注册该组的 MCP 记忆服务器。一个 Agent 可以加入多个组，各组数据库互不合并。旧注册不会自动转成独立库；如果旧版本曾共用数据库，请先核验并重新配置独立库。跨组 Agent 有权主动转述它可访问的内容，独立工具空间并非信息流隔离保证。":"Private by default. Each Agent keeps its private memory; joining a named project group adds a separate MCP memory server. An Agent may join multiple groups, without merging their databases. Older registrations are not automatically isolated; if they previously shared a database, verify and reconfigure private stores first. An overlapping member can actively relay information it is permitted to read; separate tool namespaces are not an information-flow guarantee."}</p>
      <fieldset className="mt-4 grid gap-3 sm:grid-cols-2">
        <legend className="sr-only">{zh?"记忆模式":"Memory mode"}</legend>
        {(["private","groups"] as const).map(value=><label key={value} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-4 ${mode===value?"border-[var(--accent)]":"border-line"}`}>
          <input type="radio" name="memory-scope" checked={mode===value} onChange={()=>{setMode(value);setConfirmed(false);}}/>
          {value==="private"?<Lock size={20} aria-hidden="true"/>:<Users size={20} aria-hidden="true"/>}
          <span><strong>{value==="private"?(zh?"独立记忆（默认）":"Private memory (default)"):(zh?"共享组（主动开启）":"Shared groups (opt-in)")}</strong><br/><span className="text-sm text-muted">{value==="private"?(zh?"配置各自独立库":"Configure separate stores"):(zh?"按项目管理多个组":"Manage named project groups")}</span></span>
        </label>)}
      </fieldset>
      {restoreError&&<div className="mt-3 rounded-lg border border-line p-3">
        <p role="alert" className="text-sm">{zh?"检测到格式或组名不兼容的旧草稿，已保留原本地内容，当前草稿暂不覆盖它。只有你明确重置后才重新保存。":"An incompatible old draft was found and preserved locally. Current changes will not overwrite it until you explicitly reset the stored draft."}</p>
        <button type="button" className={buttonClass+" mt-2"} onClick={()=>{setDraft(initialDraft);setActive("");setConfirmed(false);setRestoreError(false);setDraftEvent("");}}>{zh?"重置旧草稿（不改实际配置）":"Reset stored draft (no config change)"}</button>
      </div>}
      {mode==="private"&&<div className="mt-4">
        <fieldset className="grid gap-2 sm:grid-cols-3">
          <legend className="mb-2 font-semibold">{zh?"配置哪些 Agent 的独立记忆":"Choose Agents to configure private memory"}</legend>
          {memoryTargets.map(([id,label])=><label key={id} className="flex min-h-11 items-center gap-2 rounded border border-line p-2">
            <input type="checkbox" aria-label={label} checked={draft.private.includes(id)} onChange={()=>revise(old=>({...old,private:old.private.includes(id)?old.private.filter(agent=>agent!==id):[...old.private,id]}))}/>
            <span>{label}{memoryPrivateManual.has(id)&&<small className="ml-1 text-muted">({zh?"手动":"manual"})</small>}</span>
          </label>)}
        </fieldset>
        <p className="mt-3 text-sm text-muted">{zh?"这里配置私有服务器，不会自动退出任何共享组，也不会改变未勾选的 Agent。旧安装不会自动修改；请选择共享组中的明确退出操作。":"Configuring the private server does not leave existing groups or change unchecked Agents. Old installations are not automatically modified; use an explicit Leave action in a group."}</p>
      </div>}
    </div>

    {mode==="groups"&&<div className="min-w-0 rounded-xl border border-line bg-panel p-4 sm:p-5">
      <h3 className="flex items-center gap-2 text-base font-semibold"><Layers size={20} aria-hidden="true"/>{zh?"项目共享组草稿":"Project group drafts"}</h3>
      <p className="mt-2 text-sm text-muted">{zh?"每张卡片代表一份独立组记忆。相同名字可能对应已有组；不要把组名视为访问密码。下面的选择只生成命令，既不是当前成员列表，也不会自动退出任何 Agent。":"Each card represents an independent group store. A matching name may already exist; names are not passwords. Selections only generate commands, are not the current member list, and never remove an Agent automatically."}</p>
      <form className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end" onSubmit={event=>{event.preventDefault();if(canAdd)addGroup(name);}}>
        <label className="min-w-0 flex-1 text-sm">{zh?"共享组名称":"Shared group name"}
          <input data-testid="memory-group-name" value={name} onChange={event=>setName(event.target.value)} maxLength={17} placeholder="film-project" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="mt-1 block w-full rounded border border-line bg-panel p-2" aria-invalid={name.length>0&&(!nameValid||duplicate)}/>
        </label>
        <button type="submit" className={buttonClass} disabled={!canAdd}><Plus size={16} aria-hidden="true"/>{zh?"添加组草稿":"Add group draft"}</button>
      </form>
      {name.length>0&&!nameValid&&<p role="alert" className="mt-2 text-sm">{zh?"组名须以小写字母或数字开头，最多 17 字符，只允许小写字母、数字、连字符，不得使用系统保留名。":"Start with a lowercase letter or digit, up to 17 characters; lowercase letters, digits and hyphens only, excluding reserved names."}</p>}
      {draft.groups.length>=MAX_GROUPS&&<p role="alert" className="mt-2 text-sm">{zh?"已达到 50 个本地草稿组上限，请移除不需要的草稿。":"The local draft limit is 50 groups. Remove unused drafts to add more."}</p>}
      {duplicate&&<p role="alert" className="mt-2 text-sm">{zh?"同名草稿已存在。":"A draft with this name already exists."}</p>}
      <p role="status" className="mt-2 text-sm text-muted">{draftEvent}</p>
      {draft.groups.length===0?<p className="my-4 rounded-lg border border-line p-4 text-muted">{zh?"尚无组草稿。输入明确的项目组名后再添加，不会自动加入已有组。":"No group drafts. Enter an explicit project group name to begin; no existing group is joined automatically."}</p>:
        <div className={`my-4 grid gap-3 sm:grid-cols-2 ${draft.groups.length>=3?"xl:grid-cols-3":""}`}>
          {draft.groups.map(group=><article key={group.name} className={`min-w-0 rounded-lg border p-3 ${active===group.name?"border-[var(--accent)]":"border-line"}`}>
            <button type="button" aria-label={zh?`编辑组 ${group.name}`:`Edit group ${group.name}`} aria-pressed={active===group.name} className="w-full min-w-0 rounded text-left" onClick={()=>{setActive(group.name);setShowMembers(true);}}>
              <span className="flex items-center gap-2 font-semibold"><Users size={17} aria-hidden="true"/><span className="break-all">{group.name}</span></span>
              <span className="block break-all text-xs text-muted">cortexdb-group-{group.name}</span>
              <span className="mt-2 block text-sm text-muted">{zh?`计划加入 ${group.join.length} · 计划退出 ${group.leave.length}`:`${group.join.length} planned joins · ${group.leave.length} planned leaves`}</span>
              {(group.join.length>0||group.leave.length>0)&&<span className="mt-2 flex flex-wrap gap-1">{group.join.map(id=><span key={"join:"+id} className="rounded border border-line px-2 py-1 text-xs">+ {agentLabel(id)}</span>)}{group.leave.map(id=><span key={"leave:"+id} className="rounded border border-line px-2 py-1 text-xs">− {agentLabel(id)}</span>)}</span>}
            </button>
            <button type="button" onClick={()=>removeGroup(group.name)} aria-label={zh?`移除草稿 ${group.name}`:`Remove draft ${group.name}`} className="mt-2 min-h-9 text-sm text-muted underline">{zh?"移除草稿（不退组）":"Remove draft (not Leave)"}</button>
          </article>)}
        </div>}
      <MemoryGroupOverview locale={locale} draft={draft} status={status}/>
      {selectedGroup&&<fieldset className="mt-4 min-w-0 rounded-lg border border-line p-3">
        <legend className="px-2 font-semibold">{zh?"编辑组":"Edit group"}: <span className="break-all">{selectedGroup.name}</span></legend>
        <p className="mb-3 text-sm text-muted">{zh?"选择明确的加入 / 退出操作。「不变」不生成命令，其他组和私有服务器不受影响。":"Choose explicit Join / Leave actions. No change generates no command; other groups and private servers are unaffected."}</p>
        <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
          <label className="min-w-0 flex-1 text-sm">{zh?"筛选 Agent":"Filter Agents"}
            <input data-testid="memory-filter-agents" value={agentFilter} onChange={event=>{setAgentFilter(event.target.value);setShowMembers(true);}} placeholder={zh?"名称，例如 Codex":"Name, e.g. Codex"} className="mt-1 block w-full rounded border border-line bg-panel p-2" type="search"/>
          </label>
          <label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" data-testid="memory-only-relevant" checked={onlyRelevant} onChange={event=>{setOnlyRelevant(event.target.checked);setShowMembers(true);}}/>{zh?"仅计划操作或快照成员":"Only planned or snapshot members"}</label>
          <button type="button" className={buttonClass} onClick={()=>{setAgentFilter("");setOnlyRelevant(false);setShowMembers(true);}}>{zh?"重置筛选":"Reset filter"}</button>
          <button type="button" className={buttonClass} aria-expanded={showMembers} aria-controls="memory-group-agent-list" onClick={()=>setShowMembers(old=>!old)}>{showMembers?(zh?"收起成员列表":"Collapse member list"):(zh?"展开成员列表":"Expand member list")}</button>
        </div>
        <div id="memory-group-agent-list" className={showMembers?"grid gap-2 sm:grid-cols-2 xl:grid-cols-3":"hidden"}>
          {visibleTargets.length===0&&<p className="text-sm text-muted">{zh?"没有匹配的 Agent，调整或重置筛选即可。":"No matching Agents; adjust or reset the filter."}</p>}
          {visibleTargets.map(([id,label])=>{
            const reported=actualGroup?.members.find(member=>member.agent===id);
            return <label key={id} className="min-w-0 rounded-lg border border-line p-2">
              <span className="block font-semibold">{label}{memoryManual.has(id)&&<small className="ml-1 text-muted">({zh?"手动":"manual"})</small>}</span>
              <span className="block text-xs text-muted">{reported?(statusSource==="local"?(zh?"本机快照：":"Local snapshot: "):(zh?"导入状态：":"Imported: "))+statusLabel(reported.state,zh):(status?(zh?"快照未列出":"Not listed in snapshot"):(zh?"未核验":"Not verified"))}</span>
              <select aria-label={zh?`${selectedGroup.name} ${label} 操作`:`${selectedGroup.name} ${label} action`} value={actionFor(selectedGroup,id)} onChange={event=>setAction(selectedGroup.name,id,event.target.value as Action)} className="mt-2 block w-full rounded border border-line bg-panel p-2 text-sm">
                <option value="none">{zh?"不变":"No change"}</option><option value="join">{zh?"计划加入":"Plan join"}</option><option value="leave">{zh?"计划退出":"Plan leave"}</option>
              </select>
            </label>;
          })}
        </div>
      </fieldset>}
      <p className="mt-3 text-sm text-muted">{zh?"组内成员可以读取、写入、修正和删除组内记忆；退出仅移除额外注册，不删除数据库，也无法撤回别人已读的内容。不会抓取、迁移或自动融合原对话。":"Members can read, write, correct and delete group memories. Leaving removes only the additional registration, never the database, and cannot retract already-read content. No original chats are scraped, migrated or automatically merged."}</p>
      {draft.groups.length>0&&<button type="button" className={buttonClass+" mt-3"} onClick={()=>{revise(old=>({...old,groups:[]}));setActive("");setDraftEvent(zh?"所有组草稿已清除；实际配置和数据库未改变。":"All group drafts cleared; configurations and databases are unchanged.");}}>{zh?"清除所有组草稿（不退组）":"Clear all group drafts (not Leave)"}</button>}
      <p className="mt-2 text-sm text-muted">{restoreError?(zh?"旧草稿等待重置；当前操作仅留在此页。":"Old draft awaits reset; current changes stay on this page only."):persistError?(zh?"本地保存不可用；草稿仅保留在当前页面。":"Local storage unavailable; drafts stay on this page only."):(zh?"草稿仅在此浏览器保存组名与所选操作，请勿使用包含隐私信息的名称；不保存真实配置、状态快照或记忆内容。":"Only group names and selected draft actions are saved in this browser; avoid confidential names. No real config, status snapshot or memory content is persisted.")}</p>
    </div>}

    <div className="rounded-xl border border-line bg-panel p-4 sm:p-5">
      <h3 className="font-semibold">{zh?"真实配置状态（快照）":"Actual configuration status (snapshot)"}</h3>
      <p className="mt-2 text-sm text-muted">{zh?"可以运行只读命令，将 JSON 输出粘贴到下方；或者在下方连接授权的本机管理。手动导入不访问本机配置、不发送网络请求、不持久化导入数据。快照仅反映 CLI 解析到的客户端配置，可能过时，手动 Agent 未经实际核验。":"Run this read-only command and paste its JSON output, or connect authorized local management below. Manual import does not access local configs, send network requests or persist imported data. Snapshots cover only resolved client profiles and can be stale; manual Agents are not verified."}</p>
      <CommandBox kind="status" title={zh?"读取状态":"Read status"} label={zh?"状态命令":"Status command"} value="cortexdb memory-group status --json" zh={zh}/>
      <label className="mt-3 block text-sm">{zh?"状态 JSON":"Status JSON"}
        <textarea data-testid="memory-status-input" value={statusText} onChange={event=>{setStatusText(event.target.value);setStatusError(false);}} maxLength={200_000} rows={4} className="mt-1 w-full rounded border border-line bg-panel p-3 font-mono text-xs" placeholder='{"schema_version":1,"groups":[],"agents":[]}'/>
      </label>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={!statusText.trim()} className={buttonClass} onClick={importStatus}>{zh?"导入状态快照":"Import status snapshot"}</button>
        <button type="button" disabled={!status&&!statusText} className={buttonClass} onClick={()=>{setStatus(null);setStatusText("");setStatusError(false);setConfirmed(false);}}>{zh?"清除快照":"Clear snapshot"}</button>
      </div>
      {statusError&&<p role="alert" className="mt-2 text-sm">{zh?"无法识别此状态 JSON。请使用当前 CLI 的 schema_version: 1 输出；保留之前的有效快照。":"Invalid status JSON. Use current CLI schema_version: 1 output; any previous valid snapshot is retained."}</p>}
      {!status?<p className="mt-3 text-sm text-muted">{zh?"真实安装状态未核验。":"Actual installation state not verified."}</p>:
        <div data-testid="memory-status-snapshot" className="mt-4 space-y-3">
          <p className="text-sm text-muted">{zh?`${statusSource==="local"?"本机读取快照":"已导入快照"}：${status.groups.length} 个组，${status.agents.length} 个 Agent（非实时）`:`${statusSource==="local"?"Local snapshot":"Imported snapshot"}: ${status.groups.length} groups, ${status.agents.length} Agents (not live)`}</p>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{status.groups.map(group=><article key={group.name} className="min-w-0 rounded-lg border border-line p-3">
            <strong className="break-all">{group.name}</strong>
            {group.local_store&&<p className="mt-1 text-sm text-muted">{zh?"本地库：":"Local store: "}{statusLabel(group.local_store,zh)}</p>}
            {group.local_store==="unsafe"&&<p role="alert" className="text-sm">{zh?"导入时报告不安全库路径，已禁用加入的执行和打开命令；可计划明确退出（仅删除匹配的额外注册，不删除数据）。":"This snapshot reports an unsafe store path. Joining/apply and opening are blocked; an explicit Leave of a matching registration remains possible without deleting data."}</p>}
            <ul className="mt-2 space-y-1 text-sm">{group.members.length===0&&<li className="text-muted">{zh?"未检测到成员注册（库仍可能保留）":"No detected member registrations (store may remain)"}</li>}{group.members.map(member=><li key={member.agent}>{agentLabel(member.agent)} <span className="text-muted">· {statusLabel(member.state,zh)}</span></li>)}</ul>
            <button type="button" disabled={draft.groups.some(item=>item.name===group.name)||draft.groups.length>=MAX_GROUPS} className={buttonClass+" mt-2"} onClick={()=>addGroup(group.name)}>{zh?`计划此组 ${group.name}`:`Plan group ${group.name}`}</button>
          </article>)}</div>
          <details className="rounded-lg border border-line p-3"><summary className="cursor-pointer font-semibold">{zh?"Agent 与独立库状态":"Agent and private-store status"}</summary><ul className="mt-2 grid gap-1 sm:grid-cols-2 text-sm">{status.agents.map(agent=><li key={agent.agent} className="rounded border border-line p-2">{agentLabel(agent.agent)} · {statusLabel(agent.state,zh)}<br/>{zh?"独立库：":"Private: "}{statusLabel(agent.private,zh)}</li>)}</ul></details>
        </div>}
    </div>

    <MemoryGroupLocalManager locale={locale} plan={mode==="groups"?batchPlan:{schema_version:1,operations:[]}} manualJoins={manualJoin} blocked={unsafeJoins} onStatus={snapshot=>{setStatus(snapshot);setStatusSource("local");setConfirmed(false);setStatusError(false);}}/>
    <div className="min-w-0 space-y-4 rounded-xl border border-line bg-panel p-4 sm:p-5">
      <h3 className="font-semibold">{zh?"配置命令草稿（未应用）":"Configuration command draft (not applied)"}</h3>
      <p className="text-sm text-muted">{zh?"先逐条检查预览，再应用。手动客户端（含 DSH、Hermes）请将导出内容合并为额外服务器注册，不覆盖默认私有服务器；保存后完全退出、重启受影响 Agent，并重新读取状态检查。Continue 应在目标工作区运行；Continue IDE 另存 cortexdb-group-<slug>.json，不覆盖私有 cortexdb.json。DSH 每组单独保存到稳定文件名，更新同文件或原配置 id；每组 --patch 只传一次，不重复追加。Zed、Amp、LM Studio、VS Code 均提供手动配置导出（VS Code 为旧格式，优先 Copilot 原生）。":"Review previews individually, then apply. For manual clients including DSH and Hermes, merge exports as additional server entries without replacing the private server. Fully restart affected Agents after saving, then read status again. Run Continue in the intended workspace; save a separate cortexdb-group-<slug>.json for Continue IDE, not the private cortexdb.json. Save each DSH group to a stable file, update that file or original row ID, and pass its --patch only once; never append it again. Zed, Amp, LM Studio and VS Code require manual configuration export (prefer native Copilot over legacy VS Code)."}</p>
      <CommandBox kind="preview" title={zh?"1. 预览 / 手动导出":"1. Preview / manual export"} label={zh?"配置命令":"Configuration commands"} value={preview} zh={zh}/>
      <label className="flex items-start gap-2 rounded-lg border border-line p-3">
        <input type="checkbox" data-testid="memory-confirm" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
        <span>{zh?"我已核对目标、组名及预览；知道组内成员可访问共享记忆，保存后必须重启，手动配置需自己合并或移除。":"I reviewed the targets, group names and previews; I understand shared access, the restart requirement and manual configuration steps."}</span>
      </label>
      <CommandBox kind="apply" title={zh?"2. 已确认后手动执行":"2. Apply manually after confirmation"} label={zh?"执行配置命令":"Apply commands"} value={apply} disabled={!confirmed||unsafeJoins} zh={zh}/>
      {unsafeJoins&&<p role="alert" className="text-sm">{zh?"导入状态标记了待加入组的不安全库路径；暂不显示执行命令，请先检查并重新导入状态。":"An imported snapshot marks a planned Join store as unsafe. Apply commands remain hidden until resolved and rechecked."}</p>}
      {!confirmed&&<p className="text-sm text-muted">{zh?"勾选上方确认后才显示执行命令；草稿变化会重置确认。此离线命令草稿不会执行任何命令。":"Confirm above to display apply commands. Draft changes reset confirmation. This offline command draft never executes commands."}</p>}
      {manualLeave.length>0&&<ul className="rounded-lg border border-line p-3 text-sm">
        <li className="font-semibold">{zh?"以下手动客户端没有自动退出命令，请仅移除对应组的额外服务器注册，保留私有注册和数据库：":"No automatic Leave commands for these manual clients. Remove only the corresponding group's extra registration, keeping private registration and databases:"}</li>
        {manualLeave.map(item=><li key={item.name+":"+item.agent}>{item.name} · {agentLabel(item.agent)}</li>)}
      </ul>}
      {mode==="groups"&&<div className="space-y-3 rounded-lg border border-line p-3">
        <h4 className="font-semibold">{zh?"批量配置（可选）":"Batch configuration (optional)"}</h4>
        <p className="text-sm text-muted">{zh?`当前有 ${batchPlan.operations.length} 项可自动配置的组操作。计划文件仅包含组名、目标 Agent 和加入/退出，不包含路径或记忆；手动客户端不包含在计划内。先下载文件，按实际下载路径运行预览，确认预览回执，再替换应用命令中的占位符。也可继续使用上面的单项命令，两种方式不要重复执行。`:`${batchPlan.operations.length} native group actions. The plan contains only group names, target Agent IDs and join/leave actions, without paths or memory; manual clients are excluded. Download the file, preview using its actual path, review the receipt, then replace the placeholder in the apply command. Alternatively use the single commands above; do not execute both workflows.`}</p>
        {batchPlan.operations.length>MAX_BATCH_OPERATIONS&&<p role="alert" className="text-sm">{zh?"超出一次批量处理的 100 项上限。请分批调整草稿，或使用上方单项命令。":"The batch limit is 100 operations. Divide the drafts into smaller batches or use the single commands above."}</p>}
        <button type="button" className={buttonClass} data-testid="memory-download-plan" disabled={!batchReady||unsafeJoins} onClick={()=>{
          const blob=new Blob([JSON.stringify(batchPlan,null,2)+"\n"],{type:"application/json"});
          const url=URL.createObjectURL(blob);const anchor=document.createElement("a");anchor.href=url;anchor.download="cortexdb-memory-plan.json";anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
        }}><Download size={16} aria-hidden="true"/>{zh?"下载批量计划 (JSON)":"Download batch plan (JSON)"}</button>
        <CommandBox kind="batch-preview" title={zh?"批量预览（只读）":"Batch preview (read-only)"} label={zh?"批量预览命令":"Batch preview command"} value={batchReady&&!unsafeJoins?"cortexdb memory-group batch --plan cortexdb-memory-plan.json --dry-run":""} zh={zh}/>
        <CommandBox kind="batch-apply" title={zh?"批量执行（先替换回执占位符）":"Batch apply (replace receipt placeholder first)"} label={zh?"批量执行命令":"Batch apply command"} value={batchReady&&!unsafeJoins?"cortexdb memory-group batch --plan cortexdb-memory-plan.json --confirm PASTE_RECEIPT_FROM_PREVIEW":""} disabled={!confirmed||unsafeJoins} zh={zh}/>
      </div>}
      <CommandBox kind="inspect" title={zh?"3. 查看记忆库":"3. Open memory stores"} label={zh?"查看记忆库命令":"Inspector commands"} value={inspect} zh={zh}/>
      {mode==="groups"&&probe&&<div className="space-y-2">
        <p className="text-sm text-muted">{zh?"实际连接自检仅在该组库首次使用创建后运行；只读验证 MCP 工具发现，不会创建空库或调用模型。静态配置快照不代表自检通过，手动客户端须在原生应用中确认。":"Run connection checks only after first use has created the group store. They verify MCP tool discovery read-only, without creating an empty store or invoking a model. A static snapshot is not a passed probe; verify manual clients in the native app."}</p>
        <CommandBox kind="probe" title={zh?"4. 只读连接自检（可选）":"4. Read-only connection checks (optional)"} label={zh?"连接自检命令":"Connection check commands"} value={probe} zh={zh}/>
      </div>}
      <p className="text-sm text-muted">{zh?"查看命令一次运行一条；并行查看需不同 --port。文件级隔离不是同一操作系统账号下恶意进程的安全沙箱。":"Run one Inspector command at a time, or use different --port values. File isolation is not a security sandbox against malicious processes under the same OS account."}</p>
    </div>
  </section>;
}
