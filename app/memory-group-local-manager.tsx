"use client";

import {useEffect,useRef,useState} from "react";
import {ShieldCheck, Lock, Download} from "lucide-react";
import {parseMemoryStatus,MAX_BATCH_OPERATIONS,agentLabel,type AgentId,type ManualJoin,type MemoryBatchPlan,type MemoryGroupStatus,memoryManual} from "./memory-group-model";
import type {GroupAccess} from "../src/cli/group-access.js";
import type {Locale} from "./i18n.js";
import {parseUniqueJson} from "../src/sdk/unique-json.js";

const tokenPattern=/^[0-9a-f]{64}$/;
const buttonClass="inline-flex min-h-10 items-center gap-2 rounded border border-line px-3 py-2 text-sm disabled:opacity-40";
type Reply={ok?:boolean;tools?:unknown;status?:unknown;output?:unknown;receipt?:unknown;error?:unknown;partial?:unknown;filename?:unknown;content?:unknown};
type Command={action:"status"}|{action:"preview";plan:MemoryBatchPlan}|{action:"apply";plan:MemoryBatchPlan;receipt:string}|{action:"export";group:string;target:AgentId;access?:GroupAccess}|{action:"probe";group:string;target:AgentId};
const record=(v:unknown):v is Reply=>typeof v==="object"&&v!==null&&!Array.isArray(v);

async function requestLocal(token:string,body:Command) {
  const response=await fetch("/api/agent-groups",{
    method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${token}`},
    body:JSON.stringify(body),cache:"no-store",credentials:"same-origin",redirect:"error",referrerPolicy:"no-referrer",
    signal:AbortSignal.timeout(body.action==="apply"?120_000:30_000),
  });
  const raw=await response.text();
  if(raw.length>220_000)throw new Error("Oversized local management response");
  const data:unknown=parseUniqueJson(raw);
  if(!record(data))throw new Error("Invalid local management response");
  return {ok:response.ok&&data.ok===true,data};
}

/** No implicit access: all requests are initiated by a user action. The token
 * lives in React state only and is never stored, exported or put in URLs. */
export default function MemoryGroupLocalManager({locale,plan,manualJoins,blocked,status,onStatus,onConnection,onVerified}:{
  locale:Locale;plan:MemoryBatchPlan;manualJoins:ManualJoin[];blocked:boolean;status:MemoryGroupStatus|null;
  onStatus:(value:MemoryGroupStatus)=>void;
  onConnection:(connected:boolean)=>void;
  onVerified:(value:MemoryGroupStatus,plan:MemoryBatchPlan)=>number;
}){
  const zh=locale==="zh";
  const [secret,setSecret]=useState("");
  const [token,setToken]=useState("");
  const [busy,setBusy]=useState<"connect"|"status"|"preview"|"apply"|"export"|"probe"|null>(null);
  const [notice,setNotice]=useState("");
  const [output,setOutput]=useState("");
  const [receipt,setReceipt]=useState<{key:string;revision:number;value:string}|null>(null);
  const [confirmed,setConfirmed]=useState(false);
  const [needsRefresh,setNeedsRefresh]=useState(false);
  const [probeId,setProbeId]=useState("");
  const [probeResult,setProbeResult]=useState("");
  const probes=status?.groups.flatMap(g=>g.local_store==="present"?g.members
    .filter(m=>m.state==="matching"&&!memoryManual.has(m.agent))
    .map(m=>({group:g.name,target:m.agent,id:g.name+":"+m.agent})):[])??[];
  const selected=probes.find(p=>p.id===probeId)??probes[0];
  const pending=useRef(false);
  const key=JSON.stringify({plan,manualJoins});
  const currentKey=useRef(key);
  const currentBlocked=useRef(blocked);
  const revision=useRef(0);
  if(currentKey.current!==key||currentBlocked.current!==blocked){revision.current++;currentKey.current=key;currentBlocked.current=blocked;}
  const validPlan=plan.operations.length>0&&plan.operations.length<=MAX_BATCH_OPERATIONS&&!blocked&&!needsRefresh;

  useEffect(()=>{setReceipt(null);setConfirmed(false);},[key,blocked]);
  useEffect(()=>{
    if(!receipt)return;
    const timer=setTimeout(()=>{
      setReceipt(null);setConfirmed(false);
      setNotice(zh?"预览已过期，请重新预览。":"Preview expired. Preview the plan again.");
    },10*60*1000);
    return ()=>clearTimeout(timer);
  },[receipt]);
  function begin(stage:NonNullable<typeof busy>){
    if(pending.current)return false;
    pending.current=true;setBusy(stage);setNotice("");return true;
  }
  function end(){pending.current=false;setBusy(null);}
  function invalidate(){setReceipt(null);setConfirmed(false);}
  async function statusWith(value:string){
    const reply=await requestLocal(value,{action:"status"});
    const parsed=reply.ok&&parseMemoryStatus(JSON.stringify(reply.data.status??null));
    if(!parsed)throw new Error("Invalid status response");
    setNeedsRefresh(false);setProbeResult("");onStatus(parsed);
    return parsed;
  }
  function safeOutput(data:Reply,credential:string){
    // The server supplies user-visible diagnostics. Never echo a token in the UI
    // even if an unexpected response repeats it. Render as plain text.
    const value=typeof data.output==="string"?data.output:typeof data.error==="string"?data.error:"";
    return value.split(credential).join("[redacted]").slice(0,24_000);
  }
  async function connect(){
    if(!tokenPattern.test(secret)||!begin("connect"))return;
    const value=secret;setSecret("");setOutput("");invalidate();
    try {await statusWith(value);setToken(value);onConnection(true);setNotice(zh?"已连接本机并读取配置快照。":"Connected to this computer; configuration snapshot read.");}
    catch{setToken("");setNotice(zh?"连接未获确认。请确认 Inspector 以 --manage-agents 启动，并输入当前终端显示的 token。":"Connection not confirmed. Start Inspector with --manage-agents and use the token shown in its terminal.");}
    finally{end();}
  }
  async function refresh(){
    if(!token||!begin("status"))return;
    invalidate();setOutput("");
    try{await statusWith(token);setNotice(zh?"已刷新本机配置快照。":"Local configuration snapshot refreshed.");}
    catch{setNeedsRefresh(true);setNotice(zh?"刷新失败。请先刷新状态再预览。":"Refresh failed. Refresh the snapshot before previewing.");}
    finally{end();}
  }
  async function preview(){
    if(!token||!validPlan||!begin("preview"))return;
    invalidate();setOutput("");
    const expectedKey=key, expectedRevision=revision.current;
    try{
      const reply=await requestLocal(token,{action:"preview",plan});
      if(currentKey.current!==expectedKey||revision.current!==expectedRevision||currentBlocked.current){setNotice(zh?"预览期间草稿发生变化；请重新预览。":"Draft changed during preview; preview again.");return;}
      setOutput(safeOutput(reply.data,token));
      if(!reply.ok||typeof reply.data.receipt!=="string"||!tokenPattern.test(reply.data.receipt)){
        setNotice(zh?"预览未通过，未执行任何配置写入。":"Preview did not pass. No configuration apply was requested.");return;
      }
      setReceipt({key:expectedKey,revision:expectedRevision,value:reply.data.receipt});
      setNotice(zh?"预览通过。核对下面的结果后，确认才可应用。":"Preview passed. Review the results below and confirm before applying.");
    }catch{setNotice(zh?"预览请求未获确认；未发出应用请求。":"Preview was not confirmed; no apply request was sent.");}
    finally{end();}
  }
  async function apply(){
    if(!token||!validPlan||!receipt||receipt.key!==key||receipt.revision!==revision.current||!confirmed||!begin("apply"))return;
    // A receipt is consumed by a single explicit click. Never replay an apply
    // after transport failure or automatically retry a partially completed batch.
    const expectedReceipt=receipt.value;invalidate();setOutput("");
    const applyingRevision=revision.current;
    let successful=false;
    let result:string;
    try{
      const reply=await requestLocal(token,{action:"apply",plan,receipt:expectedReceipt});
      setOutput(safeOutput(reply.data,token));
      successful=reply.ok;
      result=reply.ok
        ? (zh?"应用已完成。完全退出并重启受影响的 Agent 才会生效。":"Apply completed. Fully restart affected Agents to take effect.")
        : (zh?"应用未全部成功；可能已有部分配置写入。请检查结果，不要直接重试。":"Apply was not fully successful; some configurations may have changed. Inspect results; do not retry blindly.");
    }catch{
      result=zh?"未收到明确的应用结果，可能已有配置写入。请勿直接重试。":"Apply outcome is unknown; configurations may have changed. Do not retry blindly.";
    }
    try{
      const fresh=await statusWith(token);
      result+=zh?" 已刷新本机配置快照。":" Local configuration snapshot refreshed.";
      if(successful&&applyingRevision===revision.current){
        const verified=onVerified(fresh,plan);
        const total=plan.operations.length;
        const agents=[...new Set(plan.operations.map(op=>agentLabel(op.target)))].join(", ");
        result+=zh?` 配置回读一致 ${verified}/${total}。请重启 ${agents}。`:` Verified ${verified}/${total} registrations. Restart ${agents}.`;
        if(verified<total)result+=zh?" 未核实项已保留，请检查后再操作。":" Unverified changes retained for review.";
      }else if(successful)result+=zh?" 草稿已变化，本次未清除任何选项。":" The draft changed and has been kept.";
    }
    catch{setNeedsRefresh(true);result+=zh?" 回读失败，草稿已保留，请先刷新状态。":" Readback failed. Draft retained. Refresh status before previewing.";}
    setNotice(result);end();
  }
  async function probe(){
    if(!token||!selected||needsRefresh||!begin("probe"))return;
    const label=selected.group+" · "+agentLabel(selected.target);
    setProbeResult("");
    try{
      const reply=await requestLocal(token,{action:"probe",group:selected.group,target:selected.target});
      if(!reply.ok||reply.data.tools!==5)throw new Error("Discovery failed");
      setProbeResult(label+(zh?" 已发现 5 个只读工具。未调用模型，宿主授权和在线状态仍需在客户端核实。":" · 5 read-only tools discovered. No model call. Check approval and live status in the host."));
    } catch {
      setProbeResult(label+(zh?" 自检未通过。请刷新配置，核对库已初始化且注册仍匹配。":" · Discovery failed. Refresh and check that the store exists and the registration matches."));
    }finally{end();}
  }
  async function downloadExport(item:ManualJoin){
    if(!token||blocked||!begin("export"))return;
    const expectedKey=key,expectedRevision=revision.current;
    // This is a separate read-only export, not a batch preview or mutation.
    try{
      const reply=await requestLocal(token,{action:"export",group:item.name,target:item.agent,...(item.access?{access:item.access}:{})});
      if(currentKey.current!==expectedKey||revision.current!==expectedRevision||currentBlocked.current){
        setNotice(zh?"导出期间草稿发生变化，请重新下载。":"Draft changed during export; download again.");return;
      }
      const filename=reply.data.filename,content=reply.data.content;
      const expectedFilename=item.agent==="deepseek-harness"?`cortexdb-group-${item.name}.cordis.yml`:`cortexdb-group-${item.name}-${item.agent}.json`;
      if(!reply.ok||filename!==expectedFilename||typeof content!=="string"||content.length===0||content.length>128_000||content.includes(token)){
        setNotice(zh?"未取得有效配置片段，未下载也未修改任何配置。":"No valid configuration fragment received; nothing was downloaded or configured.");return;
      }
      const url=URL.createObjectURL(new Blob([content],{type:"application/octet-stream"}));const anchor=document.createElement("a");
      anchor.href=url;anchor.download=expectedFilename;anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      setNotice(zh?`已生成下载：${expectedFilename}。尚未写入宿主配置，请手动合并额外组注册。`:`Download prepared: ${expectedFilename}. Host configuration is unchanged; merge the additional group registration manually.`);
    }catch{setNotice(zh?"配置片段导出失败；未发出配置应用请求。":"Configuration fragment export failed; no apply request was sent.");}
    finally{end();}
  }
  function forget(){onConnection(false);setProbeResult("");setToken("");setSecret("");invalidate();setOutput("");setNotice(zh?"已断开并忘记 token；配置不会撤销。":"Disconnected and token forgotten; existing configurations are not reverted.");}

  return <div id="memory-manager" tabIndex={-1} data-testid="memory-local-manager" className="mg-card mg-manager">
    <h3><ShieldCheck aria-hidden="true" size={18}/>{zh?"本机管理":"Local manager"}</h3>
    {!token&&<>
      <p className="mg-hint">{zh?"在终端启动管理模式，输入本次连接码。连接只读取配置摘要，应用前需预览并确认。":"Start in management mode and enter the session code. Connecting reads a summary. Applying requires preview and confirmation."}</p>
      <code className="mg-launch">cortexdb ui --manage-agents</code>
    </>}
    {!token?<form className="grid gap-2" onSubmit={event=>{event.preventDefault();void connect();}}>
      <label className="min-w-0 flex-1 text-sm">{zh?"本机连接码 · 仅本次会话":"Connection code · this session"}
        <input data-testid="memory-local-token" type="password" value={secret} disabled={!!busy}
          onChange={e=>setSecret(e.target.value.trim())} autoComplete="off" autoCapitalize="none" spellCheck={false}
          maxLength={256} aria-invalid={!!secret&&!tokenPattern.test(secret)} aria-describedby="ix-token-hint"
          className="mt-1 block w-full rounded border border-line bg-panel p-2"/>
      </label>
      <p id="ix-token-hint" className="mg-hint">{zh?"复制终端显示的完整 64 位连接码，只包含数字和小写字母 a–f。":"Paste the full 64-character code from the terminal, using digits and lowercase a–f."}</p>
      <button type="submit" className={buttonClass+" mg-primary"} disabled={!!busy||!tokenPattern.test(secret)}><Lock aria-hidden="true" size={16}/>{busy==="connect"?(zh?"连接中…":"Connecting…"):(zh?"连接并读取状态":"Connect and read status")}</button>
    </form>:<>
      <p data-testid="memory-local-connected" className="text-sm font-semibold">{zh?"已连接（当前页面会话）":"Connected (current page session)"}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={!!busy} onClick={()=>void refresh()}>{zh?"刷新本机状态":"Refresh local status"}</button>
        <button type="button" className={buttonClass} disabled={!!busy} onClick={forget}>{zh?"断开并忘记 token":"Disconnect and forget token"}</button>
      </div>
      <p className="text-sm text-muted">{zh?`可预览 ${plan.operations.length} 项。手动接入与独立库单独处理。`:`${plan.operations.length} native group operations. Manual targets still require export/import; private servers are outside this batch.`}</p>
      <button type="button" data-testid="memory-local-preview" className={buttonClass+" mg-primary"} disabled={!!busy||!validPlan} onClick={()=>void preview()}>{busy==="preview"?(zh?"预览中…":"Previewing…"):(zh?"预览本机配置":"Preview local configuration")}</button>
      {receipt?.key===key&&receipt.revision===revision.current&&validPlan&&<ul className="mg-review">
        {plan.operations.map(op=><li key={op.group+":"+op.target}>{op.group} · {agentLabel(op.target)} → <b>{op.action==="leave"?(zh?"退出":"Leave"):op.access==="read-only"?(zh?"只读":"Read only"):(zh?"读写":"Read & write")}</b></li>)}
      </ul>}
      {receipt?.key===key&&receipt.revision===revision.current&&validPlan&&<label className="flex min-h-11 items-start gap-2 rounded-lg border border-line p-3">
        <input type="checkbox" data-testid="memory-local-confirm" checked={confirmed} disabled={!!busy} onChange={event=>setConfirmed(event.target.checked)}/>
        <span>{zh?"我已核对预览和每项权限。跨配置写入可能部分完成，保存后需要重启。":"I checked each permission and preview. Changes across profiles may partially apply. Restart affected Agents after saving."}</span>
      </label>}
      <button type="button" data-testid="memory-local-apply" className={buttonClass+(confirmed?" mg-primary":"")} disabled={!!busy||!validPlan||!receipt||receipt.key!==key||receipt.revision!==revision.current||!confirmed} onClick={()=>void apply()}>{busy==="apply"?(zh?"应用中…":"Applying…"):(zh?"确认并应用本机配置":"Confirm and apply locally")}</button>
      {busy==="apply"&&<p className="text-sm text-muted">{zh?"请等待结果；离开页面无法撤销已有写入。":"Wait for the outcome; navigating away cannot undo writes already made."}</p>}
    </>}
    <p data-testid="memory-local-notice" role="status" className="text-sm">{notice}</p>
    {output&&<div><p className="mb-1 text-xs text-muted">{zh?"上一次本机响应（非当前计划保证）":"Last local response (not a guarantee for the current plan)"}</p><pre data-testid="memory-local-output" tabIndex={0} className="max-h-72 w-full overflow-auto whitespace-pre-wrap break-words rounded border border-line p-3 font-mono text-xs">{output}</pre></div>}
    {token&&<>
      {manualJoins.length>0&&<div data-testid="memory-local-manual-downloads" className="space-y-2 rounded-lg border border-line p-3">
        <h4 className="font-semibold">{zh?"手动客户端配置片段":"Manual configuration files"}</h4>
        <p className="text-sm text-muted">{zh?"片段含本机路径，请单独保存并合并到宿主，保留私有注册。DSH 每组只传一次 --patch。":"Files include local paths. Merge each entry manually and keep the private registration. Pass --patch once per DSH group."}</p>
        {manualJoins.map(item=><div key={item.name+":"+item.agent} className="flex flex-wrap items-center justify-between gap-2 rounded border border-line p-2">
          <span className="text-sm"><strong>{item.name}</strong> · {agentLabel(item.agent)} · {item.access==="read-only"?(zh?"只读":"Read only"):(zh?"读写":"Read & write")}</span>
          <button data-testid={`memory-export-${item.name}-${item.agent}`} type="button" className={buttonClass} disabled={!!busy||blocked} onClick={()=>void downloadExport(item)}><Download size={16} aria-hidden="true"/>{zh?"下载配置片段":"Download configuration fragment"}</button>
        </div>)}
      </div>}
      {!needsRefresh&&selected&&<div className="mg-probe">
        <label className="block">{zh?"已初始化的组 · MCP 自检":"Initialized stores · MCP check"}
          <select data-testid="memory-probe-target" className="mt-2 w-full" value={selected.id} disabled={!!busy}
            onChange={e=>{setProbeId(e.target.value);setProbeResult("");}}>
            {probes.map(p=><option key={p.id} value={p.id}>{p.group} · {agentLabel(p.target)}</option>)}
          </select>
        </label>
        <button type="button" className={buttonClass} disabled={!!busy} data-testid="memory-live-probe" onClick={()=>void probe()}>
          {busy==="probe"?(zh?"检查中…":"Checking…"):(zh?"只读连接自检":"Check read-only connection")}
        </button>
        <p role="status" data-testid="memory-probe-result">{probeResult}</p>
      </div>}
    </>}
  </div>;
}
