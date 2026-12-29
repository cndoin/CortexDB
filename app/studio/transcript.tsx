"use client";
import {useState} from "react";
import {Check,FileUp,Plus} from "lucide-react";
import {memoryTargets,type AgentId} from "../memory-group-model";
import {maxBytes,newId,parseTranscript,type Line} from "./model";
import {post} from "./spaces";
import {useStudio} from "./state";
import {Avatar,Dialog,nameOf} from "./ui";
export type Launch={kind:"start"|"import"|"forward";group:string;lines?:Line[];title?:string};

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
  const [request]=useState(newId);
  const [id]=useState(newId);
  const allowed=!baseGroup&&(!!token||sample);
  const chosen=items.filter((_,i)=>!omit.includes(i));
  function parse(value:string,who:AgentId,type:typeof format){
    // Changing the fallback author must not silently reselect excluded messages.
    setProblem("");
    try{setItems(parseTranscript(value,who,type));}
    catch(e){setItems([]);setProblem(t(e instanceof Error&&e.message==="size"?"size":"invalid"));}
  }
  async function read(file:File){
    setItems([]);setText("");setOmit([]);setProblem("");
    if(file.size>maxBytes){setProblem(t("size"));return;}
    setBusy(true);
    try{
      const type=/\.jsonl$/i.test(file.name)?"jsonl":/\.json$/i.test(file.name)?"json":"txt";
      const raw=new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer());
      setText(raw);setFormat(type);
      const original=type==="json"?JSON.parse(raw)?.title:null;
      const name=typeof original==="string"&&original.trim()?original:file.name.replace(/\.[^.]+$/,"");
      setTitle(name.replace(/[\u0000-\u001f]/g," ").trim().slice(0,120));
      parse(raw,agent,type);
    }catch{setProblem(t("invalid"));}finally{setBusy(false);}
  }
  const valid=title.trim()&&!(group&&!allowed)&&(!forwarding||data.group!==group)&&
    (data.kind==="start"||chosen.length>0);
  async function save(){
    if(!valid||busy)return;
    setBusy(true);setProblem("");
    try{
      await post("studio",{action:"start",id,title:title.trim(),request,group,lines:chosen},token);
      created(id,group);
    }catch(e){const message=e instanceof Error?e.message:"";setProblem(t(message==="size"||message==="locked"||message==="invalid"||message==="conflict"?message:"error"));}finally{setBusy(false);}
  }
  return <Dialog title={t(upload?"import":forwarding?"forward":"new")} close={close} t={t} busy={busy} wide={upload||forwarding}>
    <form className="st-form" onSubmit={e=>{e.preventDefault();void save();}}>
      {upload&&<>
        <label>{t("source")}<select disabled={busy} value={agent} onChange={e=>{
          const id=e.target.value as AgentId;setAgent(id);if(text)parse(text,id,format);
        }}>{memoryTargets.map(([id,title])=><option value={id} key={id}>{title}</option>)}</select></label>
        <label className="st-upload"><FileUp size={20}/><b>{t("upload")}</b><small>JSON · JSONL · Markdown · TXT</small>
          <input type="file" aria-label={t("upload")} accept=".json,.jsonl,.txt,.md" disabled={busy} onChange={e=>{
            const file=e.target.files?.[0];if(file)void read(file);e.target.value="";
          }}/></label>
      </>}
      <label>{t("title")}<input required readOnly={busy} autoFocus={!upload} maxLength={120} value={title} onChange={e=>setTitle(e.target.value)} placeholder={t("title")}/></label>
      <label>{t("space")}<select disabled={busy} value={group} onChange={e=>setGroup(e.target.value)}>
        {(!forwarding||data.group)&&<option value="">{baseGroup?"#"+baseGroup:t("private")}</option>}
        {!baseGroup&&spaces.filter(s=>!forwarding||s.name!==data.group).map(s=><option key={s.name} value={s.name}>{s.label} · #{s.name}</option>)}
      </select></label>
      {baseGroup&&forwarding?<p className="st-warning">{t("singleStore")}</p>:group&&!allowed&&<button type="button" className="st-link" onClick={connect}>{t("locked")}</button>}
      {(group&&allowed||baseGroup)&&<p className="st-warning">{t("sharedHint")}</p>}
      {forwarding&&<p className="st-tip">{t("forwardHint")}</p>}
      {items.length>0&&<>
        <b>{t("preview")} · {chosen.length}/{items.length}</b><p className="st-tip">{t("review")}</p>
        <div className="st-options st-pick">{items.map((line,i)=><label key={i} className="st-check">
          <input type="checkbox" disabled={busy} checked={!omit.includes(i)} onChange={e=>setOmit(e.target.checked?omit.filter(n=>n!==i):[...omit,i])}/>
          <Avatar id={line.author} size={24}/><span><b>{nameOf(line.author,t)}</b><br/>{line.text}</span>
        </label>)}</div>
      </>}
      {problem&&<p role="alert" className="st-danger">{problem}</p>}
      <div className="st-controls"><button type="button" className="st-soft" disabled={busy} onClick={close}>{t("cancel")}</button>
        <button className="st-primary" disabled={!valid||busy}>{data.kind==="start"?<Plus size={17}/>:<Check size={17}/>}{t(data.kind==="start"?"new":"save")}</button>
      </div>
    </form>
  </Dialog>;
}
