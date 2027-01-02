"use client";
import {useState} from "react";
import {Check,FileUp,Plus} from "lucide-react";
import {memoryTargets,type AgentId} from "../memory-group-model";
import {batches,maxTranscriptBytes,newId,parseTranscript,transcriptDigest,type Line,type PendingImport} from "./model";
import {post} from "./spaces";
import {useStudio} from "./state";
import {Avatar,Dialog,nameOf} from "./ui";
export type Launch={kind:"start"|"import"|"forward";group:string;lines?:Line[];title?:string;source?:{id:string;nodes:{node:string;revision?:number}[]};resume?:PendingImport&{id:string}};

export function TranscriptDialog({data,close,created}:{data:Launch;close:()=>void;created:(id:string,group:string)=>void}){
  const {t,spaces,sample,token,connect,baseGroup}=useStudio();
  const forwarding=data.kind==="forward",upload=data.kind==="import";
  const [agent,setAgent]=useState<AgentId>("codex");
  const [text,setText]=useState(""),[format,setFormat]=useState<"json"|"jsonl"|"txt">("json");
  const [group,setGroup]=useState(forwarding?data.group?"":spaces[0]?.name??"":data.group);
  const [title,setTitle]=useState(data.title??"");
  const [items,setItems]=useState<Line[]>(data.lines??[]);
  const [omit,setOmit]=useState<number[]>([]);
  const [problem,setProblem]=useState("");
  const [busy,setBusy]=useState(false);
  const [request]=useState(()=>data.resume?.request??newId());
  const [id]=useState(()=>data.resume?.id??newId());
  const [prior,setPrior]=useState<(PendingImport&{id:string;title:string})|null>(null);
  const [progress,setProgress]=useState<{done:number;total:number}|null>(null);
  const [page,setPage]=useState(0);
  const perPage=40,locked=busy||!!progress||!!prior;
  const allowed=!baseGroup&&(!!token||sample);
  const omitted=new Set(omit);
  const chosen=items.filter((_,i)=>!omitted.has(i));
  function parse(value:string,who:AgentId,type:typeof format){
    // Changing the fallback author must not silently reselect excluded messages.
    setProblem("");
    try{setItems(parseTranscript(value,who,type));}
    catch(e){setItems([]);setProblem(t(e instanceof Error&&e.message==="size"?"size":"invalid"));}
  }
  async function read(file:File){
    setItems([]);setText("");setOmit([]);setPage(0);setProblem("");
    if(file.size>maxTranscriptBytes){setProblem(t("fileLimit"));return;}
    setBusy(true);
    try{
      const type=/\.jsonl$/i.test(file.name)?"jsonl":/\.json$/i.test(file.name)?"json":"txt";
      const raw=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      setText(raw);setFormat(type);
      const original=type==="json"?JSON.parse(raw)?.title:null;
      const name=typeof original==="string"&&original.trim()?original:file.name.replace(/\.[^.]+$/,"");
      if(!data.resume)setTitle(name.replace(/[\u0000-\u001f]/g," ").trim().slice(0,120));
      parse(raw,agent,type);
    }catch{setProblem(t("invalid"));}finally{setBusy(false);}
  }
  const valid=title.trim()&&!(group&&!allowed)&&(!forwarding||data.group!==group)&&
    (data.kind==="start"||chosen.length>0);
  async function save(){
    if(!valid||busy)return;
    setBusy(true);setProblem("");
    try{
      if(!chosen.length)await post("studio",{action:"start",id,title:title.trim(),request,group,lines:[]},token);
      else{
        let payload=chosen;
        if(forwarding&&data.source){
          const selected=data.source.nodes.filter((_,i)=>!omitted.has(i));
          const origins:string[]=[];
          for(let i=0;i<selected.length;i+=250){
            const d=await post<{origins:string[]}>("studio",{action:"trace",group:data.group,id:data.source.id,refs:selected.slice(i,i+250)},token);
            origins.push(...d.origins);
          }
          payload=chosen.map((line,i)=>({...line,origin:origins[i]}));
        }
        const chunks=batches(payload),digest=await transcriptDigest(payload,forwarding?"":id);
        if(forwarding&&chunks.length>1&&!prior&&!progress){
          const result=await post<{receipt:typeof prior}>("studio",{action:"pendingCopy",group,digest},token);
          if(result.receipt){setPrior(result.receipt);return;}
        }
        if(prior&&(prior.digest!==digest||prior.total!==chosen.length||prior.parts!==chunks.length))throw Error("conflict");
        if(data.resume&&(digest!==data.resume.digest||chunks.length!==data.resume.parts||chosen.length!==data.resume.total)){
          setProblem(t("wrongFile"));return;
        }
        // Re-send the last unconfirmed batch with identical receipts. A new
        // dialog can pick up the durable cursor after a device restart.
        const begin=progress?.done??prior?.next??data.resume?.next??0;
        setProgress({done:begin,total:chunks.length});
        for(let part=begin;part<chunks.length;part++){
          await post("studio",{action:"import",id:prior?.id??id,request:prior?.request??request,title:prior?.title??title.trim(),group,part,parts:chunks.length,
            total:chosen.length,digest,lines:chunks[part]},token);
          setProgress({done:part+1,total:chunks.length});
        }
      }
      created(prior?.id??id,group);
    }catch(e){const message=e instanceof Error?e.message:"";setProblem(t(message==="size"||message==="locked"||message==="invalid"||message==="conflict"?message:"error"));}finally{setBusy(false);}
  }
  return <Dialog title={t(upload?"import":forwarding?"forward":"new")} close={close} t={t} busy={busy} wide={upload||forwarding}>
    <form className="st-form" onSubmit={e=>{e.preventDefault();void save();}}>
      {data.resume&&<p className="st-warning">{t("incomplete")}</p>}
      {upload&&<>
        <label>{t("source")}<select disabled={locked} value={agent} onChange={e=>{
          const id=e.target.value as AgentId;setAgent(id);if(text)parse(text,id,format);
        }}>{memoryTargets.map(([id,title])=><option value={id} key={id}>{title}</option>)}</select></label>
        <label className="st-upload"><FileUp size={20}/><b>{t("upload")}</b><small>JSON · JSONL · Markdown · TXT</small>
          <input type="file" aria-label={t("upload")} accept=".json,.jsonl,.txt,.md" disabled={locked} onChange={e=>{
            const file=e.target.files?.[0];if(file)void read(file);e.target.value="";
          }}/></label>
      </>}
      <label>{t("title")}<input required readOnly={locked||!!data.resume} autoFocus={!upload} maxLength={120} value={title} onChange={e=>setTitle(e.target.value)} placeholder={t("title")}/></label>
      <label>{t("space")}<select disabled={locked||!!data.resume} value={group} onChange={e=>setGroup(e.target.value)}>
        {(!forwarding||data.group)&&<option value="">{baseGroup?"#"+baseGroup:t("private")}</option>}
        {!baseGroup&&spaces.filter(s=>!forwarding||s.name!==data.group).map(s=><option key={s.name} value={s.name}>{s.label} · #{s.name}</option>)}
      </select></label>
      {baseGroup&&forwarding?<p className="st-warning">{t("singleStore")}</p>:group&&!allowed&&<button type="button" className="st-link" onClick={connect}>{t("locked")}</button>}
      {(group&&allowed||baseGroup)&&<p className="st-warning">{t("sharedHint")}</p>}
      {forwarding&&<p className="st-tip">{t("forwardHint")}</p>}
      {items.length>0&&<>
        <b>{t("preview")} · {chosen.length}/{items.length}</b><p className="st-tip">{t("review")}</p>
        <div className="st-options st-pick">{items.slice(page*perPage,(page+1)*perPage).map((line,index)=>{const i=page*perPage+index;return <label key={i} className="st-check">
          <input type="checkbox" disabled={locked} checked={!omitted.has(i)} onChange={e=>setOmit(e.target.checked?omit.filter(n=>n!==i):[...omit,i])}/>
          <Avatar id={line.author} size={24}/><span><b>{nameOf(line.author,t)}</b><br/>{line.text}</span>
        </label>;})}</div>
        {items.length>perPage&&<div className="st-between"><button type="button" className="st-link" disabled={!page} onClick={()=>setPage(n=>n-1)}>{t("priorPage")}</button><span>{page+1} / {Math.ceil(items.length/perPage)}</span><button type="button" className="st-link" disabled={(page+1)*perPage>=items.length} onClick={()=>setPage(n=>n+1)}>{t("continuePage")}</button></div>}
      </>}
      {prior&&<p className="st-warning">{t("continueCopy")} · {prior.title} · {prior.next} / {prior.parts}</p>}
      {progress&&<div className="st-progress" role="status"><span>{t("batch")} · {progress.done} / {progress.total}</span>
        <progress max={progress.total} value={progress.done}/></div>}
      {problem&&<p role="alert" className="st-danger">{problem}</p>}
      <div className="st-controls"><button type="button" className="st-soft" disabled={busy} onClick={close}>{t("cancel")}</button>
        <button className="st-primary" disabled={!valid||busy}>{data.kind==="start"?<Plus size={17}/>:<Check size={17}/>}{t(data.kind==="start"?"new":progress||data.resume||prior?"resumeImport":"save")}</button>
      </div>
    </form>
  </Dialog>;
}
