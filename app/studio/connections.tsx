"use client";
import {useEffect,useState} from "react";
import {ArrowRight,Check,CircleCheck,FlaskConical,RefreshCw,ShieldCheck} from "lucide-react";
import {type AgentId,agentLabel,memoryManual,type MemoryGroupStatus} from "../memory-group-model";
import {members,post,type Space} from "./spaces";
import {getStatus} from "./setup";
import {useStudio} from "./state";
import {Avatar,Dialog} from "./ui";

export type Layer="planView"|"configured"|"verifiedView";
interface Member{tools:number;read:true;write:"confirmed"|"denied";received:number[]}
type Report={checkedAt:string;isolated:boolean;members:Member[];scope:"isolated-mcp"};
type Check=Report&{ids:AgentId[];discovered:AgentId[];signature:string};
type Checks=Record<string,Check>;
const signature=(s:Space,profile:string)=>JSON.stringify([profile,s.name,s.people]);
const minutes=10;
export function configured(space:Space,status:MemoryGroupStatus|null){
  const group=status?.groups.find(g=>g.name===space.name);
  const result:Space={...space,people:{}};
  for(const row of group?.members??[])if(row.state==="matching")result.people[row.agent]=row.access??"read-write";
  return result;
}
export function useLinks(spaces:Space[]){
  const {status,profile,token}=useStudio();
  const [layer,setLayer]=useState<Layer>("planView"),[checks,save]=useState<Checks>({});
  const [time,setTime]=useState(Date.now);
  useEffect(()=>{const id=setInterval(()=>setTime(Date.now()),15000);return()=>clearInterval(id);},[]);
  useEffect(()=>{save({});setLayer("planView");},[token,profile,status]);
  const current=(space:Space)=>{
    const entry=checks[space.name];
    if(entry?.signature!==signature(space,profile)||time-Date.parse(entry.checkedAt)>=minutes*60000)return;
    return entry;
  };
  const visible=layer==="planView"?spaces:spaces.map(space=>{
    const actual=configured(space,status);
    if(layer==="configured")return actual;
    const report=current(space);
    for(const id of members(actual))if(!report?.discovered.includes(id)||space.people[id]!==actual.people[id])delete actual.people[id];
    return actual;
  });
  return {layer,setLayer,current,visible,record:(s:Space,check:Check)=>save(prev=>({...prev,[s.name]:check}))};
}

export function LinkPanel({space,record,report}:{space:Space;record:(space:Space,check:Check)=>void;report?:Check}){
  const {t,lang,profile,token,connect,sample,access,status,notify,setStatus}=useStudio();
  const [show,setShow]=useState(false),[busy,setBusy]=useState(false),[problem,setProblem]=useState(false);
  const [omit,setOmit]=useState<AgentId[]>([]);
  const [step,setStep]=useState("");
  const ids=members(space).filter(id=>!omit.includes(id));
  const [last,setLast]=useState<Check>();
  const presented=report??(show?last:undefined);
  const actual=configured(space,status);
  const live=status?.groups.find(g=>g.name===space.name)?.local_store==="present";
  const valid=ids.length>=2&&ids.length<=8;
  async function run(){
    if(busy||!token||!valid)return;
    setBusy(true);setStep("MCP");setProblem(false);setLast(undefined);
    try{
      const result=await post<Report>("agent-groups",{action:"verify",group:space.name,
        roles:ids.map(id=>space.people[id])},token,undefined,profile);
      if(result.scope!=="isolated-mcp"||result.members.length!==ids.length||!result.isolated)throw Error();
      const discovered:AgentId[]=[];
      const snapshot=await getStatus(token,profile);
      const group=snapshot.groups.find(g=>g.name===space.name);
      for(const id of ids){
        if(group?.local_store!=="present"||configured(space,snapshot).people[id]!==space.people[id]||memoryManual.has(id))continue;
        setStep(agentLabel(id));
        try{
          const d=await post<{tools:number}>("agent-groups",{action:"probe",group:space.name,target:id},token,undefined,profile);
          if(d.tools===5)discovered.push(id);
        }catch{/* Report unverified registrations independently. */}
      }
      const final=await getStatus(token,profile);
      const unchanged=JSON.stringify(final)===JSON.stringify(status);
      if(!unchanged){setStatus(final,token);notify(t("statusChanged"));setProblem(true);return;}
      const proof={...result,ids,discovered,signature:signature(space,profile)};
      setLast(proof);record(space,proof);
    }catch{setProblem(true);}
    finally{setBusy(false);}
  }
  return <>
    <button type="button" className="st-proof-launch" onClick={()=>{setShow(true);setLast(undefined);setProblem(false);}} data-testid="open-links">
      <ShieldCheck size={19}/><span><b>{t("checkLinks")}</b>
        <small>{report?report.discovered.length+" / "+report.ids.length+" · "+new Date(report.checkedAt).toLocaleTimeString(lang):t("checkHint")}</small></span>
      <ArrowRight size={16}/>
    </button>
    {show&&<Dialog wide title={t("checkLinks")} busy={busy} t={t} close={()=>setShow(false)}>
      <div className="st-form">
        <div className="st-destination"><b>{space.label}</b><span>#{space.name}</span><span>{profile}</span></div>
        <p className="st-tip">{t("probeScope")}</p>
        <div className="st-verify-grid">
          {members(space).map(id=><label key={id} className="st-check">
            <input type="checkbox" checked={ids.includes(id)} disabled={busy} onChange={()=>{setOmit(omit.includes(id)?omit.filter(n=>n!==id):[...omit,id]);}}/>
            <Avatar id={id} size={25}/><span><b>{agentLabel(id)}</b><small>
              {t(space.people[id]==="read-only"?"reader":"writer")} · {t(memoryManual.has(id)?"manual":actual.people[id]===space.people[id]?"configured":"draft")}</small></span>
          </label>)}
        </div>
        {!valid&&<small>{t("checkRange")}</small>}
        {sample?<p className="st-warning">{t("sampleHint")}</p>:!live&&token&&<p className="st-tip">{t("newStoreHint")}</p>}
        {busy&&<p role="status"><RefreshCw size={16}/> {t("sync")} · {step}</p>}
        {!busy&&!problem&&presented&&<div className="st-proof" data-testid="link-results">
          <b><FlaskConical size={16}/>{t("checkPassed")} · {new Date(presented.checkedAt).toLocaleString(lang)}</b>
          {presented.ids.map((id,i)=>{
            const member=presented.members[i];
            return <div className="st-proof-row" key={id}>
              <div><b>{agentLabel(id)}</b>
                <small>{member.tools} MCP · {t(member.write==="denied"?"writeDenied":"writePassed")}</small>
              </div>
              <div>{member.received.length?member.received.map(j=><span key={j}><Check size={13}/>{agentLabel(presented.ids[j])} → {agentLabel(id)}</span>):<span>{t("readPassed")}</span>}
                <small>{t(presented.discovered.includes(id)?"discovered":"unverified")}</small>
              </div>
            </div>;
          })}
          <span><CircleCheck size={16}/>{t("controlClear")}</span>
          <p className="st-tip">{t("nativeHint")}</p>
        </div>}
        {problem&&<p role="alert" className="st-danger">{t("checkFailed")}</p>}
        <div className="st-controls">
          <button type="button" className="st-soft" disabled={busy} onClick={()=>access(space)}>{t("setup")}</button>
          {token?<button className="st-primary" disabled={!valid||busy} onClick={run}>{t("runLinks")}</button>:
            <button className="st-primary" onClick={()=>sample?setShow(false):connect()}>{t(sample?"done":"connect")}</button>}
        </div>
      </div>
    </Dialog>}
  </>;
}
