"use client";
import {useEffect,useState} from "react";
import {ArrowRight,Check,Clock3,Download,FileJson,FileText,History,Pause,Play,Trash2} from "lucide-react";
import {conversationFile,maxNativeText,maxTranscriptBytes,maxTranscriptLines,type Message} from "./model";
import {post} from "./spaces";
import {useStudio} from "./state";
import {Avatar,Dialog,download,nameOf} from "./ui";
import type {Selection} from "./threads";

type Base={thread:Selection;close:()=>void;done:(erased?:boolean)=>void};
export type RecordAction={kind:"correct"|"history";item:Message;suggestion?:string};
function Target({thread}:{thread:Selection}){
  const {spaces,baseGroup,t}=useStudio();
  const label=spaces.find(s=>s.name===thread.group)?.label??(baseGroup?"#"+baseGroup:t("private"));
  return <div className="st-destination"><span>{label}</span><ArrowRight size={14}/><b>{thread.title||t("feed")}</b></div>;
}

export function RevisionDialog({thread,data,close,done,append}:Base&{data:RecordAction;append:()=>Promise<void>}){
  const {t,lang,token,readOnly}=useStudio();
  const {id,group}=thread;
  const {item,suggestion}=data;
  const [value,setValue]=useState(suggestion??item.text);
  const [editing,setEditing]=useState(data.kind==="correct");
  const [later,setLater]=useState(false),[date,setDate]=useState("");
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState("");
  const [versions,setVersions]=useState<Message[]>([]);
  const [more,setMore]=useState(false);
  useEffect(()=>{
    if(editing)return;
    const ctl=new AbortController();
    post<{versions:Message[];more:boolean}>("studio",{action:"history",group,id,node:item.id},token,ctl.signal)
      .then(d=>{if(!ctl.signal.aborted){setVersions(d.versions);setMore(d.more);}})
      .catch(()=>{if(!ctl.signal.aborted)setProblem(t("error"));});
    return()=>ctl.abort();
  },[editing,id,group,item.id,token,t]);
  const valid=!busy&&!readOnly&&value.trim()&&value.trim()!==item.text.trim()&&(!later||Date.parse(date)>Date.now());
  async function apply(){
    if(!valid)return;
    setBusy(true);setProblem("");
    try{
      await post("studio",{action:"correct",group,id,node:item.id,original:item.text,content:value.trim(),
        ...(later?{effective:new Date(date).toISOString()}:{})},token);
      done();
    }catch(e){setProblem(t(e instanceof Error&&e.message==="conflict"?"conflict":"error"));}
    finally{setBusy(false);}
  }
  return <Dialog t={t} title={t(editing?"correct":"versions")} busy={busy} close={close} wide>
    <div className="st-form">
      <Target thread={thread}/>
      {editing?<><div className="st-before">
        <small>{t("priorValue")} · {nameOf(item.author,t)}</small>
        <p>{item.text}</p>
      </div>
      <label>{t("newValue")}<textarea autoFocus className="st-revision" maxLength={maxNativeText} rows={4}
        readOnly={busy} value={value} onChange={e=>setValue(e.target.value)}/></label>
      <label className="st-check"><input type="checkbox" checked={later} onChange={e=>setLater(e.target.checked)} disabled={busy}/>
        <Clock3 size={16}/>{t("effectiveLater")}</label>
      {later&&<label>{t("validUntil")}<input type="datetime-local" value={date} disabled={busy} onChange={e=>setDate(e.target.value)}/></label>}
      <p className="st-tip">{t("correctionScope")}</p>
      <div className="st-controls"><button className="st-link" disabled={busy} onClick={close}>{t("cancel")}</button>
        {suggestion!==undefined&&<button className="st-soft" disabled={busy||value!==suggestion} onClick={async()=>{
          setBusy(true);try{await append();close();}finally{setBusy(false);}
        }}>{t("appendFact")}</button>}
        <button className="st-primary" disabled={!valid} onClick={apply}><Check size={16}/>{t(later?"effectiveLater":"replaceFact")}</button>
      </div></>:<div className="st-revisions">
        {versions.map((v,i)=><article key={v.id}>
          <div className="st-inline"><Avatar id={v.author} size={23}/><b>{nameOf(v.author,t)}</b>
            <small>{new Date(v.at).toLocaleString(lang)}</small></div>
          <p>{v.text}</p>
          {i>0&&!readOnly&&!item.until&&v.text!==item.text&&
            <button className="st-link" onClick={()=>{setValue(v.text);setEditing(true);}}><History size={14}/>{t("useVersion")}</button>}
        </article>)}
        {more&&<button className="st-link" onClick={async()=>{
          setBusy(true);
          try{
            const next=await post<{versions:Message[];more:boolean}>("studio",{action:"history",group,id,node:versions.at(-1)?.id},token);
            setVersions([...versions,...next.versions.slice(1)]);setMore(next.more);
          }catch{setProblem(t("error"));}finally{setBusy(false);}
        }}>{t("load")}</button>}
      </div>}
      {problem&&<p role="alert" className="st-danger">{problem}</p>}
    </div>
  </Dialog>;
}

type Plan={count:number;bookmarks:number;inactive:number;guardrails:number;receipt:string;phrase:string};
export function VisibilityDialog({thread,erase,close,done}:Base&{erase:boolean}){
  const {t,token,readOnly}=useStudio();
  const {id,group,version,paused}=thread;
  const [plan,setPlan]=useState<Plan|null>(null);
  const [confirm,setConfirm]=useState("");
  const [busy,setBusy]=useState(false),[problem,setProblem]=useState("");
  useEffect(()=>{
    if(!erase)return;
    const ctl=new AbortController();
    setPlan(null);setConfirm("");
    post<Plan>("studio",{action:"erasePreview",id,group,version},token,ctl.signal).then(p=>{
      if(!ctl.signal.aborted)setPlan(p);
    }).catch(()=>{if(!ctl.signal.aborted)setProblem(t("conflict"));});
    return()=>ctl.abort();
  },[id,group,version,erase,token,t]);
  const title=t(erase?"deleteForever":paused?"resumeAgent":"pauseAgent");
  const valid=!busy&&!readOnly&&!problem&&(!erase||plan&&confirm===plan.phrase);
  async function submit(){
    if(!valid)return;
    setBusy(true);
    try{
      await post("studio",{id,group,version,...(erase?{action:"erase",receipt:plan?.receipt,confirm}:{action:"pause",paused:!paused})},token);
      done(erase);
    }catch(e){setProblem(t(e instanceof Error&&e.message==="conflict"?"conflict":"error"));}
    finally{setBusy(false);}
  }
  return <Dialog title={title} close={close} t={t} busy={busy}>
    <div className="st-form">
      <Target thread={thread}/>
      <p className={erase?"st-warning":"st-tip"}>{t(erase?"deleteHint":paused?"resumeHint":"pauseHint")}</p>
      {erase&&plan&&<>
        <div className="st-before"><strong>{plan.count} {t("notes")}</strong>
          <p>{t("starred")} · {plan.bookmarks}　{t("keepRules")} · {plan.guardrails}</p></div>
        <label>{t("enterPhrase")} <code>{plan.phrase}</code>
          <input autoComplete="off" value={confirm} onChange={e=>setConfirm(e.target.value)} readOnly={busy}/>
        </label></>}
      {problem&&<p className="st-danger" role="alert">{problem}</p>}
      <div className="st-controls"><button className="st-soft" disabled={busy} onClick={close}>{t("cancel")}</button>
        <button disabled={!valid} className={"st-primary"+(erase?" st-destructive":"")} onClick={submit}>
          {erase?<Trash2 size={16}/>:paused?<Play size={16}/>:<Pause size={16}/>}{title}
        </button></div>
    </div>
  </Dialog>;
}

type ChatPage={messages:Message[];more:boolean;stamp?:string};
export function ExportDialog({thread,close,selection}:{thread:Selection;close:()=>void;selection:Message[]}){
  const {t,token}=useStudio();
  const [json,setJson]=useState(true);
  const [busy,setBusy]=useState(false);
  const [problem,setProblem]=useState("");
  const [count,setCount]=useState(0);
  const total=selection.length||thread.count;
  async function save(){
    setBusy(true);setProblem("");
    try{
      let rows=selection;
      if(!rows.length){
        let before:string|undefined,stamp:string|undefined,n=0,bytes=0;
        const pages:Message[][]=[];
        do{
          const page:ChatPage=await post("studio",{action:"read",group:thread.group,id:thread.id,limit:250,before},token);
          if(stamp&&stamp!==page.stamp)throw Error("conflict");
          stamp=page.stamp;
          n+=page.messages.length;setCount(n);
          bytes+=new TextEncoder().encode(JSON.stringify(page.messages.map(m=>m.text))).length;
          if(n>maxTranscriptLines||bytes>maxTranscriptBytes)throw Error("size");
          pages.push(page.messages);
          before=page.more?page.messages[0]?.id:undefined;
        }while(before);
        rows=pages.reverse().flat();
        if(rows.length!==thread.count)throw Error("conflict");
      }
      const title=selection.length?t("chosen"):thread.title;
      const raw=json?conversationFile(title,rows):rows.map(m=>nameOf(m.author,t)+"\n"+m.text).join("\n\n");
      if(new TextEncoder().encode(raw).length>maxTranscriptBytes)throw Error("size");
      download("cortexdb-"+new Date().toISOString().slice(0,10)+(json?".json":".txt"),raw);
      close();
    }catch(e){setProblem(t(e instanceof Error&&e.message==="size"?"fileLimit":e instanceof Error&&e.message==="conflict"?"conflict":"error"));}
    finally{setBusy(false);}
  }
  return <Dialog title={t("export")} t={t} close={close} busy={busy}>
    <div className="st-form">
      <Target thread={thread}/>
      <div className="st-export-modes">
        <button aria-pressed={json} disabled={busy} onClick={()=>setJson(true)}><FileJson size={21}/>{t("restoreJSON")}<small>JSON</small></button>
        <button aria-pressed={!json} disabled={busy} onClick={()=>setJson(false)}><FileText size={21}/>{t("shareText")}<small>TXT</small></button>
      </div>
      <b>{t(selection.length?"chosen":"notes")} · {total}</b>
      <p className="st-tip">{t("exportInfo")}</p>
      {busy&&<progress max={total} value={count}/>}
      {problem&&<p className="st-danger" role="alert">{problem}</p>}
      <div className="st-controls"><button className="st-soft" disabled={busy} onClick={close}>{t("cancel")}</button>
        <button className="st-primary" onClick={save} disabled={!total||busy}><Download size={16}/>{t("exportPlain")}</button></div>
    </div>
  </Dialog>;
}

export function RepairDialog({thread,close,done}:Base){
  const {t,token,readOnly}=useStudio();
  const [rows,setRows]=useState<{node:string;title:string;before:string;current:string;receipt:string}[]|null>(null);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  useEffect(()=>{
    const ctl=new AbortController();
    post<{items:typeof rows}>("studio",{action:"detached",group:thread.group,id:""},token,ctl.signal)
      .then(d=>{if(!ctl.signal.aborted)setRows(d.items);}).catch(()=>{if(!ctl.signal.aborted)setFailed(true);});
    return()=>ctl.abort();
  },[thread.group,token]);
  return <Dialog title={t("repairTitle")} t={t} close={close} busy={busy} wide>
    <div className="st-form">
      <p className="st-tip">{t("repairHint")}</p>
      {failed?<p className="st-danger" role="alert">{t("conflict")}</p>:!rows?t("sync"):!rows.length?t("noMatch"):
      <div className="st-revisions">{rows.map(({node,before,current,title,receipt})=><article key={node}>
        <b>{t("toSpace")} · {title}</b>
        <p><small>{t("priorValue")}</small><br/>{before}</p>
        <p><small>{t("newValue")}</small><br/>{current}</p>
        <button className="st-link" disabled={busy||readOnly} onClick={async()=>{
          setBusy(true);
          try{
            await post("studio",{action:"repair",group:thread.group,id:"",node,receipt},token);
            done();
          }catch{setFailed(true);}finally{setBusy(false);}
        }}><History size={15}/>{t("moveBack")}</button>
      </article>)}</div>}
    </div>
  </Dialog>;
}

export function CopyReviewDialog({thread,message,library,close,done}:Base&{message:Message;library:string}){
  const {t,token,readOnly}=useStudio();
  type Proposal={status:"available";id:string;node:string;revision:number;text:string};
  const [candidate,setCandidate]=useState<Proposal|null>(null);
  const [busy,setBusy]=useState(false),[problem,setProblem]=useState("");
  async function review(){
    setBusy(true);setProblem("");
    try{
      const result=await post<Proposal|{status:"unknown"}>("studio",{action:"reviewCopy",group:library,origin:message.origin},token);
      if(result.status==="available")setCandidate(result);
      else setProblem(t("copyUnknown"));
    }catch{setProblem(t("error"));}finally{setBusy(false);}
  }
  async function approve(){
    if(!candidate||busy||readOnly||thread.pendingImport||message.until)return;
    setBusy(true);setProblem("");
    try{
      const {id,node,revision,text}=candidate;
      // Verify the same revision is still current before transferring the
      // displayed text. A later revision always requires another review.
      const {origins}=await post<{origins:string[]}>("studio",{action:"trace",id,group:library,refs:[{node,revision}]},token);
      await post("studio",{action:"correct",group:thread.group,id:thread.id,node:message.id,
        original:message.text,content:text,copy:{from:message.origin,to:origins[0]}},token);
      done();
    }catch(e){setProblem(t(e instanceof Error&&e.message==="conflict"?"conflict":"error"));setCandidate(null);}
    finally{setBusy(false);}
  }
  return <Dialog title={t("checkCopy")} close={close} t={t} busy={busy} wide={!!candidate}>
    <div className="st-form"><Target thread={thread}/>
      <p className="st-warning">{t("copyOutdated")}</p>
      {candidate&&<div className="st-compare">
        <article><b>{t("markedCopy")}</b><p>{message.text}</p></article>
        <article><b>{t("currentSource")}</b><p>{candidate.text}</p></article>
      </div>}
      {candidate&&<p className="st-tip">{t("copyApproval")}</p>}
      {problem&&<p className="st-danger" role="alert">{problem}</p>}
      <div className="st-controls">
        <button className="st-soft" onClick={close} disabled={busy}>{t("cancel")}</button>
        {!candidate?<button className="st-primary" onClick={review} disabled={busy}>{t("compareCopy")}</button>:
          !readOnly&&!thread.pendingImport&&!message.until&&candidate.text!==message.text&&
            <button className="st-primary" onClick={approve} disabled={busy}><Check size={16}/>{t("applyCopy")}</button>}
      </div>
    </div>
  </Dialog>;
}
