"use client";
import {useEffect,useState} from "react";
import {ArrowRight,Check,Copy,Download,KeyRound,RefreshCw,ShieldCheck,Terminal} from "lucide-react";
import {agentLabel,memoryManual,memoryPrivateManual,parseMemoryStatus,type AgentId,type MemoryGroupStatus} from "../memory-group-model";
import {command,members,operations,post,profiles,type Space} from "./spaces";
import {Avatar,Dialog,download,IconButton} from "./ui";
import {useStudio} from "./state";

export async function getStatus(token:string,profile="default"){
  const data=await post<{status:unknown;profiles?:MemoryGroupStatus["profiles"]}>("agent-groups",{action:"status"},token,undefined,profile);
  const status=parseMemoryStatus(JSON.stringify(data.status));
  if(status?.scope!=="resolved_profiles_only")throw Error("invalid");
  if(data.profiles)status.profiles=data.profiles;
  return status;
}
function Code({value,command=false}:{value:string;command?:boolean}){
  const {t,portable}=useStudio();
  const text=command&&portable?value.replace(/^cortexdb /,"npm run --silent cli -- "):value;
  const [result,setResult]=useState<"copied"|"error"|null>(null);
  useEffect(()=>{setResult(null);},[text]);
  useEffect(()=>{if(result){const timer=setTimeout(()=>setResult(null),2400);return()=>clearTimeout(timer);}},[result]);
  async function copy(){
    try{await navigator.clipboard.writeText(text);setResult("copied");}catch{setResult("error");}
  }
  return <>{command&&portable&&<p className="st-tip">{t("portableHint")}</p>}
    <div className="st-code"><code>{text}</code><IconButton label={t(result??"copy")} action={copy}>
    {result==="copied"?<Check size={15}/>:<Copy size={15}/>}</IconButton>
    </div>{result&&<span role="status">{t(result)}</span>}</>;
}
export function ConnectDialog({close,forget,connected}:{close:()=>void;forget:()=>void;connected:(s:MemoryGroupStatus)=>void}){
  const {t,token,sample,setStatus,notify,manager,profile}=useStudio();
  const [value,setValue]=useState(""),[busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  async function read(){
    const code=token||value.trim();
    if(!/^[a-f0-9]{64}$/.test(code)||busy)return;
    setBusy(true);setValue("");setFailed(false);
    try{const status=await getStatus(code,profile);setStatus(status,code);connected(status);notify(t("connected"));}
    catch{setFailed(true);}finally{setBusy(false);}
  }
  return <Dialog title={t(token?"connected":"connect")} close={close} t={t} busy={busy}>
    <form className="st-form" onSubmit={e=>{e.preventDefault();void read();}}>
      <p>{sample?t("sampleHint"):t("connectHint")}</p>
      {!token&&!manager&&<Code command value="cortexdb studio --manage-agents"/>}
      {!token&&manager&&<label>{t("token")}<input type="password" autoComplete="off" spellCheck={false} maxLength={64} value={value} onChange={e=>setValue(e.target.value)}/></label>}
      {failed&&<p role="alert" className="st-danger">{t("error")}</p>}
      <div className="st-controls">
        {token&&<button className="st-link st-danger" disabled={busy} type="button" onClick={forget}>{t("disconnect")}</button>}
        {manager?<button type="submit" disabled={busy||(!token&&!/^[a-f0-9]{64}$/.test(value.trim()))} className="st-primary"><KeyRound size={15}/>{t(token?"refresh":"connect")}</button>
        :<button className="st-primary" type="button" onClick={close}>{t("done")}</button>}
      </div>
    </form>
  </Dialog>;
}

export function SetupDialog({id,initial,close}:{id:AgentId;initial?:Space;close:()=>void}){
  const {t,token,spaces,access,save,status,profile}=useStudio();
  const [group,setGroup]=useState(initial?.name??"");
  const space=spaces.find(s=>s.name===group);
  const manual=space?memoryManual.has(id):memoryPrivateManual.has(id);
  const missing=!manual&&status?.agents.find(a=>a.agent===id)?.state==="absent";
  const [role,setRole]=useState(initial?.people[id]??"read-write");
  const [saveFailed,setSaveFailed]=useState(false);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  async function fragment(){
    if(!space||!token||busy)return;
    setBusy(true);setFailed(false);
    try{
      const data=await post<{content:string;filename:string}>("agent-groups",{action:"export",target:id,group:space.name,access:role},token,undefined,profile);
      download(data.filename,data.content);
    }catch{setFailed(true);}finally{setBusy(false);}
  }
  const known=space&&space.people[id]===role;
  return <Dialog title={agentLabel(id)} close={close} t={t} busy={busy}>
    <div className="st-form">
      <div className="st-person"><Avatar id={id} size={42}/><div><b>{t(manual?"manual":"auto")}</b><small>{profiles[id]??agentLabel(id)+" · MCP"}</small></div></div>
      <label>{t("space")}<select value={group} onChange={e=>{setGroup(e.target.value);setRole(spaces.find(s=>s.name===e.target.value)?.people[id]??"read-write");}}>
        <option value="">{t("privateSetup")}</option>
        {spaces.map(s=><option key={s.name} value={s.name}>{s.label}</option>)}
      </select></label>
      {space&&<div className="st-tabs">{(["read-only","read-write"] as const).map(r=><button key={r} aria-pressed={role===r} onClick={()=>setRole(r)}>{t(r==="read-only"?"reader":"writer")}</button>)}</div>}
      <b className="st-inline"><Terminal size={16}/>{t("setup")}</b>
      {profile!=="default"&&!manual?<p className="st-tip">{profile} · {t("namedHelp")}</p>:<>
        <Code command value={command(id,space,role,missing)}/>
        <p className="st-tip">{t(manual?"merge":"step")}</p>
      </>}
      {(id==="minimax-code"||id==="mcp-json")&&<p className="st-warning">{t("sharedFile")}</p>}
      {id==="deepseek-harness"&&<Code value={"--patch "+(space?"cortexdb-group-"+space.name:"cortexdb")+".cordis.yml"}/>}
      {failed&&<p className="st-danger" role="alert">{t("error")}</p>}
      {saveFailed&&<p className="st-danger" role="alert">{t("saveFailed")}</p>}
      <div className="st-controls">
        {manual&&space&&token&&<button disabled={busy} className="st-soft" onClick={fragment}><Download size={15}/>{t("download")}</button>}
        {space?<button className="st-primary" disabled={busy} onClick={()=>{
          const next={...space,people:{...space.people,[id]:role},removed:space.removed.filter(x=>x!==id)};
          if(!known&&!save(next)){setSaveFailed(true);return;}
          access(next);
        }}>{t(known?"setup":"save")}<ArrowRight size={15}/></button>:<button className="st-primary" onClick={close}>{t("done")}</button>}
      </div>
    </div>
  </Dialog>;
}

export function AccessDialog({space,close}:{space:Space;close:()=>void}){
  const {t,token,status,setStatus,setup,connect,sample,notify,profile}=useStudio();
  const [receipt,setReceipt]=useState(""),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false);
  const [problem,setProblem]=useState(false),[refresh,setRefresh]=useState(false),[probe,setProbe]=useState("");
  const allowed=status?.profiles?.find(p=>p.name===profile)?.targets;
  const plan=operations(space,status);
  const [outcomes,setOutcomes]=useState<{target:AgentId;ok:boolean}[]>([]);
  const unavailable=plan.operations.filter(op=>allowed&&!allowed.includes(op.target));
  plan.operations=plan.operations.filter(op=>!allowed||allowed.includes(op.target));
  const manual=members(space).filter(id=>memoryManual.has(id));
  const present=status?.groups.find(g=>g.name===space.name);
  const missing=new Set(plan.operations.filter(op=>op.action==="join"&&
    status?.agents.find(a=>a.agent===op.target)?.state==="absent").map(op=>op.target));
  const conflicts=present?.members.filter(m=>m.state!=="matching").map(m=>m.agent)??[];
  const unreadable=plan.operations.filter(op=>status?.agents.find(a=>a.agent===op.target)?.state==="unreadable").map(op=>op.target);
  const review=[...new Set([...conflicts,...unreadable])];
  const blocked=missing.size>0||unreadable.length>0||plan.operations.some(op=>conflicts.includes(op.target));
  const hosts=present?.members.filter(m=>m.state==="matching"&&!memoryManual.has(m.agent))??[];
  const key=JSON.stringify(plan);
  useEffect(()=>{setReceipt("");setConfirmed(false);},[key]);
  useEffect(()=>{
    if(!receipt)return;
    const id=setTimeout(()=>{setReceipt("");setConfirmed(false);setProblem(true);},590000);
    return()=>clearTimeout(id);
  },[receipt]);
  async function run(action:"preview"|"apply"|"status",target?:AgentId){
    if(!token||busy)return;
    if(action==="apply"&&(!confirmed||!receipt||refresh))return;
    setBusy(true);setReceipt("");setConfirmed(false);setProblem(false);setProbe("");
    try{
      if(target){
        const data=await post<{tools:number}>("agent-groups",{action:"probe",group:space.name,target},token,undefined,profile);
        if(data.tools!==5)throw Error("probe");
        setProbe(agentLabel(target)+" · MCP ✓ 5");return;
      }
      if(action==="preview"){
        const data=await post<{receipt:string}>("agent-groups",{action,plan},token,undefined,profile);
        if(!/^[a-f0-9]{64}$/.test(data.receipt))throw Error("invalid");
        setReceipt(data.receipt);
      }else{
        let success=true;
        if(action==="apply"){
          try{await post("agent-groups",{action,plan,receipt},token,undefined,profile);}catch{success=false;}
        }
        const snapshot:MemoryGroupStatus=await getStatus(token,profile);
        setStatus(snapshot,token);setRefresh(false);
        if(action==="apply"){
          const group=snapshot.groups.find(g=>g.name===space.name);
          const rows=plan.operations.map(op=>{
            const profile=snapshot.agents.find(a=>a.agent===op.target);
            const member=group?.members.find(m=>m.agent===op.target);
            return {target:op.target,ok:profile?.state==="present"&&(op.action==="leave"?!member:member?.state==="matching"&&(member.access??"read-write")===op.access)};
          });
          setOutcomes(rows);
          if(success&&rows.every(row=>row.ok)){notify(t("restart"));close();}else setProblem(true);
        }
      }
    }catch{setProblem(true);if(!target&&action!=="preview")setRefresh(true);}
    finally{setBusy(false);}
  }
  return <Dialog title={space.label+" · "+t("setup")} t={t} close={close} busy={busy}>
    <div className="st-form">
      <p className="st-tip">{sample?t("sampleHint"):t("scopeHint")}</p>
      <b>{t("auto")} · {plan.operations.length}{profile!=="default"&&" · "+profile}</b>
      {unavailable.length>0&&<p className="st-warning">{t("otherProfile")} · {unavailable.map(o=>agentLabel(o.target)).join(", ")}</p>}
      {outcomes.length>0&&<div className="st-tip" role="status">{outcomes.map(row=><p key={row.target}>{agentLabel(row.target)} · {t(row.ok?"configured":"check")}</p>)}{t("remainingOnly")}</div>}
      {missing.size>0&&<p className="st-warning">{t("initAgent")}</p>}
      {review.length>0&&<p className="st-warning">{t("checkProfile")} {review.map(agentLabel).join(", ")}</p>}
      {plan.operations.map(op=><button className="st-person" key={op.target} disabled={busy||!!receipt||op.action==="leave"} onClick={()=>setup(op.target,space)}>
        <Avatar id={op.target}/><div><b>{agentLabel(op.target)}</b>{missing.has(op.target)&&<small>--create</small>}</div>
        <span>{t(op.action==="leave"?"removeAgent":op.access==="read-only"?"reader":"writer")}</span></button>)}
      {manual.length>0&&<><b>{t("manual")} · {manual.length}</b>
        {manual.map(id=><button className="st-person" key={id} disabled={busy} onClick={()=>setup(id,space)}><Avatar id={id}/><div><b>{agentLabel(id)}</b></div>{t("setup")}<ArrowRight size={15}/></button>)}</>}
      {hosts.map(m=><button className="st-person" key={"probe"+m.agent} disabled={busy||!!receipt||refresh||present?.local_store!=="present"} onClick={()=>run("status",m.agent)}>
        <ShieldCheck size={17}/><div>{agentLabel(m.agent)}</div>MCP <RefreshCw size={14}/></button>)}
      {probe&&<p role="status">{probe}</p>}
      {problem&&<p role="alert" className="st-danger">{t("error")}</p>}
      {receipt&&<label className="st-check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>{t("applyInfo")}</label>}
      <div className="st-controls">
        {plan.operations.length>0&&profile==="default"&&<button className="st-soft" disabled={busy} onClick={()=>download("cortexdb-memory-plan.json",JSON.stringify(plan,null,2))}>JSON <Download size={15}/></button>}
        {!token&&!sample?<button className="st-primary" onClick={connect}>{t("connect")}</button>:
          refresh||blocked?<button className="st-primary" disabled={busy} onClick={()=>run("status")}>{t("refresh")}</button>:
          !token||!plan.operations.length?<button className="st-primary" onClick={close} disabled={busy}>{t("done")}</button>:
          receipt?<button className="st-primary" onClick={()=>run("apply")} disabled={!confirmed||busy}><Check size={15}/>{t("apply")}</button>:
          <button className="st-primary" disabled={busy} onClick={()=>run("preview")}>{t("preview")}</button>}
      </div>
    </div>
  </Dialog>;
}
