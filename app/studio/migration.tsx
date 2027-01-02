"use client";
import {useEffect,useState} from "react";
import {ArrowDownToLine,ArrowUpFromLine,CheckCircle2,FileLock2,LockKeyhole,RefreshCw,TriangleAlert} from "lucide-react";
import {agentLabel,isAgentId} from "../memory-group-model";
import {languages} from "./languages";
import {useStudio} from "./state";
import {workspace,type Space} from "./spaces";
import {Dialog} from "./ui";
import {maxDeviceFile,openTransfer,protectTransfer} from "./device-file";
import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {words} from "./migration-words";
import "./migration.css";

type Library={id:string;target?:string;nodes?:number;commits?:number;threads?:number;bookmarks?:number;blocked?:boolean;occupied?:boolean};
type Mapping=Record<string,string>;
type Preview={receipt:string;libraries:Library[];spaces:Space[];created:string;data:ArrayBuffer;multi:boolean;changes:string};
type Result={restored:string[];failed:string[];destinations:Mapping;issues:Mapping};
type Summary={completed:Mapping;skipped:string[];issues:Mapping;uncertain:boolean};
const encodeNames=(entries:Mapping)=>Object.entries(entries).map(([id,name])=>id+"="+name).join(",");
const newTarget=(id:string,name:string)=>(id.startsWith("shared:")?"shared:":"restored:")+name;
async function planFor(data:ArrayBuffer,token:string,names:Mapping,only?:string[]):Promise<Preview>{
  const changes=encodeNames(names);
  const result=await call("preview",token,data,{"X-Cortex-Destinations":changes,...(only?{"X-Cortex-Libraries":only.join(",")}:{})});
  const plan=await result.json();
  if(!plan?.receipt||!Array.isArray(plan.libraries)||!Array.isArray(plan.spaces)||
    only&&(only.length!==plan.libraries.length||!only.every(id=>plan.libraries.some((x:Library)=>x.id===id)))||
    plan.libraries.some((row:Library)=>!row||row.target!==(names[row.id]?newTarget(row.id,names[row.id]):row.id)))throw Error("invalid");
  return {...plan,data,changes};
}
function confirmed(result:Result,ids:string[],preview:Preview){
  if(!result||!Array.isArray(result.restored)||!Array.isArray(result.failed)||!result.destinations||!result.issues)return false;
  const all=[...result.restored,...result.failed];
  return all.length===ids.length&&new Set(all).size===ids.length&&all.every(id=>
    ids.includes(id)&&preview.libraries.some(row=>row.id===id&&row.target===result.destinations[id]));
}
async function call(action:string,token:string,body:object|ArrayBuffer,extra:Record<string,string>={}){
  const binary=body instanceof ArrayBuffer;
  const res=await fetch("/studio/transfer",{method:"POST",cache:"no-store",redirect:"error",credentials:"same-origin",referrerPolicy:"no-referrer",signal:AbortSignal.timeout(120000),
    headers:{"Content-Type":binary?"application/octet-stream":"application/json","X-Cortex-Action":action,
      ...(token?{Authorization:"Bearer "+token}:{}),...(workspace?{"X-Cortex-Workspace":workspace}:{}),...extra},body:binary?body:JSON.stringify(body)});
  if(!res.ok)throw Error((await res.json()).error);
  return res;
}

export function MigrationDialog({close}:{close:()=>void}){
  const {t,lang,spaces,token,sample,connect,restoreSpaces,copy}=useStudio();
  const pos=languages.findIndex(([id])=>id===lang);
  const w=(name:keyof typeof words)=>words[name][pos];
  const [send,setSend]=useState(true),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false);
  const [pass,setPass]=useState(""),[second,setSecond]=useState(""),[problem,setProblem]=useState("");
  const [list,setList]=useState<Library[]>([]),[ids,setIds]=useState<string[]>([]);
  const [file,setFile]=useState<File|null>(null),[preview,setPreview]=useState<Preview|null>(null);
  const [result,setResult]=useState<Summary|null>(null),[saved,setSaved]=useState(false);
  const [edits,setEdits]=useState<Mapping>({});
  const [completed,setCompleted]=useState<Mapping>({});
  const [skipped,setSkipped]=useState<string[]>([]);
  const [uncertain,setUncertain]=useState<string[]>([]);
  const [draftIssue,setDraftIssue]=useState(false);
  const [sourceLabels,setSourceLabels]=useState<Mapping>({});
  const launch=(id:string)=>'cortexdb studio --db "$HOME/.cortexdb/restored/'+id.split(":")[1]+'/memory.db"';
  const label=(id:string)=>{
    const [type,name]=id.split(":");
    if(isAgentId(name)&&type==="agents")return agentLabel(name);
    if(type==="restored")return w("onDevice")+" · "+name;
    if(type==="shared"){
      const draft=preview?.spaces.find(s=>s.name===name)??spaces.find(s=>s.name===name);
      return (draft?.label??t("space"))+" · #"+name;
    }
    return w("launchLibrary");
  };
  function error(e:unknown){
    const code=e instanceof Error?e.message:"";
    return code==="size"||code==="password"||code==="unsupported"?w(code):code==="locked"||code==="conflict"||code==="invalid"?t(code):t("error");
  }
  const names=(rows:Library[])=>rows.filter(x=>!x.blocked&&x.occupied).map(x=>x.id);
  useEffect(()=>{
    let stop=false;
    call("inventory",token,{}).then(r=>r.json()).then(({libraries})=>{
      if(!Array.isArray(libraries)||libraries.some(item=>!item||typeof item.id!=="string"))throw Error("invalid");
      if(!stop){setList(libraries);setIds(names(libraries));}
    }).catch(e=>{if(!stop)setProblem(error(e));}).finally(()=>{if(!stop)setLoading(false);});
    return()=>{stop=true;};
  },[token]);
  function reset(next:boolean){
    setEdits({});setCompleted({});setSkipped([]);setUncertain([]);setDraftIssue(false);setSourceLabels({});
    setSend(next);setPreview(null);setResult(null);setFile(null);setSaved(false);
    setPass("");setSecond("");setProblem("");setIds(next?names(list):[]);
  }
  const items=send?list:preview?.libraries??[];
  const dirty=!!preview&&encodeNames(edits)!==preview.changes;
  const invalidName=(id:string,name:string)=>!isValidAgentGroupName(name)||
    items.some(item=>item.id===newTarget(id,name))||
    Object.entries(edits).some(([other,value])=>other!==id&&newTarget(other,value)===newTarget(id,name))||
    id.startsWith("shared:")&&!sample&&spaces.some(s=>s.name===name);
  const valid=preview?(dirty?!Object.entries(edits).some(([id,name])=>invalidName(id,name)):!!ids.length):
    pass.trim()&&pass.length>=10&&(send?second===pass&&ids.length&&ids.length<=84:!!file);
  function describe(id:string){
    const target=completed[id]??preview?.libraries.find(row=>row.id===id)?.target;
    const source=sourceLabels[id]??label(id);
    return target&&target!==id?source+" → "+label(target):source;
  }
  function finish(value:Result,plan:Preview){
    if(!confirmed(value,ids,plan))throw Error("invalid");
    const done={...completed},missed=[...skipped,...plan.libraries.filter(item=>!ids.includes(item.id)).map(item=>item.id)];
    const failed:Mapping={};
    for(const id of value.restored)done[id]=value.destinations[id];
    for(const id of value.failed)failed[id]=value.issues[id]??"failed";
    const written=new Set(value.restored.map(id=>value.destinations[id]));
    if(written.size&&!restoreSpaces(plan.spaces.filter(s=>written.has("shared:"+s.name))))setDraftIssue(true);
    setCompleted(done);setSkipped(missed);
    setResult({completed:done,skipped:missed,issues:failed,uncertain:false});
  }
  async function checkReceipt(plan:Preview){
    // Never repeat a write to discover whether the response was lost.
    const response=await call("status",token,{},{"X-Cortex-Preview":plan.receipt});
    finish(await response.json(),plan);
  }
  async function recheck(){
    if(!result||!preview||busy)return;
    setBusy(true);setProblem("");
    try{
      if(result.uncertain){
        try{await checkReceipt(preview);return;}catch{/* A restart loses the short-lived receipt. Re-read state only. */}
      }
      const remaining=Object.keys(result.issues);
      const keep=Object.fromEntries(Object.entries(edits).filter(([id])=>remaining.includes(id)));
      const plan=await planFor(preview.data,token,keep,remaining);
      setUncertain(result.uncertain?remaining:[]);
      setSkipped(result.skipped);setResult(null);setEdits(keep);setPreview(plan);
      setIds(plan.libraries.filter(item=>!item.occupied&&!item.blocked).map(item=>item.id));
    }catch(e){setProblem(error(e));}
    finally{setBusy(false);}
  }
  async function submit(){
    if(!valid||busy||loading||result||saved)return;
    setBusy(true);setProblem("");
    try{
      if(send){
        const res=await call("export",token,{ids,spaces:spaces.filter(s=>ids.includes("shared:"+s.name))});
        const blob=await protectTransfer(await res.arrayBuffer(),pass);
        const a=document.createElement("a");
        a.href=URL.createObjectURL(blob);
        a.download="CortexDB-"+new Date().toISOString().replace(/[:.]/g,"-")+".cortexdb";
        a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
        setSaved(true);setPass("");setSecond("");
      }else if(preview&&dirty){
        const plan=await planFor(preview.data,token,edits,items.map(row=>row.id));
        setPreview(plan);
        setIds(plan.libraries.filter(item=>!item.occupied&&!item.blocked&&
          (ids.includes(item.id)||item.target!==items.find(before=>before.id===item.id)?.target)).map(item=>item.id));
      }else if(preview){
        try{
          const response=await call("restore",token,preview.data,{"X-Cortex-Preview":preview.receipt,
            "X-Cortex-Libraries":ids.join(","),"X-Cortex-Destinations":preview.changes});
          finish(await response.json(),preview);
        }catch{
          try{await checkReceipt(preview);}
          catch{
            setResult({completed,skipped:[...skipped,...items.filter(item=>!ids.includes(item.id)).map(item=>item.id)],
              issues:Object.fromEntries(ids.map(id=>[id,"unknown"])),uncertain:true});
          }
        }
      }else if(file){
        if(file.size>maxDeviceFile)throw Error("size");
        const data=await openTransfer(await file.arrayBuffer(),pass);
        const plan=await planFor(data,token,{});
        setSourceLabels(Object.fromEntries(plan.spaces.map(s=>["shared:"+s.name,s.label+" · #"+s.name])));
        setPreview(plan);setPass("");
        setIds(plan.libraries.filter(item=>!item.occupied&&!item.blocked).map(item=>item.id));
      }
    }catch(e){setProblem(error(e));}
    finally{setBusy(false);}
  }
  return <Dialog title={t("migration")} close={close} t={t} wide busy={busy}>
    <form className="st-form mv" onSubmit={e=>{e.preventDefault();void submit();}}>
      <div className="st-tabs mv-tabs">{[true,false].map(s=>
        <button type="button" key={String(s)} disabled={busy||loading} aria-pressed={send===s} onClick={()=>{if(send!==s)reset(s);}}>
          {s?<ArrowUpFromLine size={16}/>:<ArrowDownToLine size={16}/>}{w(s?"send":"receive")}</button>)}</div>
      <p className="st-tip">{w(send?"hint":"restoreHint")}</p>
      {!sample&&!token&&<button type="button" disabled={busy} className="st-link" onClick={()=>connect()}>{w("multi")}</button>}
      {sample&&<p className="st-warning">{t("sampleHint")}</p>}
      {saved||result?<div className="mv-result" role="status" data-partial={!!result&&!!Object.keys(result.issues).length}>
        {result&&Object.keys(result.issues).length?<TriangleAlert size={24}/>:<CheckCircle2 size={24}/>}
        <strong>{saved?w("downloading"):w("completed")+" · "+Object.keys(result!.completed).length}</strong>
        {result&&<ul className="mv-details">
          {Object.entries(result.completed).map(([id,target])=><li key={id}>
            <b>{describe(id)}</b><small>{w("completed")}</small>
            {target.startsWith("restored:")&&!sample&&<>
              <code>{launch(target)}</code>
              <button type="button" className="st-link" onClick={()=>copy(launch(target))}>{t("copy")}</button>
            </>}
          </li>)}
          {Object.entries(result.issues).map(([id,code])=><li key={id} className="st-danger">
            <b>{describe(id)}</b><small>{w(code==="space"?"diskFull":code==="busy"||code==="occupied"||code==="unsupported"||code==="unknown"?code:"failed")}</small>
          </li>)}
          {result.skipped.map(id=><li key={id}><b>{describe(id)}</b><small>{w("kept")}</small></li>)}
        </ul>}
        {result&&!!Object.keys(result.issues).length&&<p className="st-tip">{w("note")}</p>}
      </div>:<>
        {loading&&<p>{t("sync")}</p>}
        {!loading&&send&&!items.length&&!problem&&<p className="st-warning">{w("empty")}</p>}
        {!send&&!preview&&<label className="st-upload"><FileLock2 size={25}/><b>{file?.name??w("backup")}</b>
          <small>.cortexdb · 32 MiB</small><input type="file" accept=".cortexdb" disabled={busy} aria-label={w("backup")}
            onChange={e=>{setFile(e.target.files?.[0]??null);setProblem("");}}/></label>}
        {preview&&<b>{t("preview")} · {new Date(preview.created).toLocaleString(lang)}</b>}
        {send&&!!items.length&&<div className="st-tip">{w("only")} · {ids.length} / {items.length} · {w("limit")}</div>}
        {preview&&!!Object.keys(completed).length&&<p className="st-tip">{w("completed")} · {Object.keys(completed).length}</p>}
        {preview&&!!uncertain.length&&<p className="st-warning">{w("unknown")}</p>}
        {!!items.length&&<div className="st-options mv-list">
          {items.map(item=>{
            const edited=Object.hasOwn(edits,item.id);
            const altered=edited?newTarget(item.id,edits[item.id])!==item.target:!send&&item.target!==item.id;
            const blocked=item.blocked||!send&&item.occupied||altered;
            return <div key={item.id} className="mv-row">
              <label className="st-check" data-blocked={!!blocked}>
                <input type="checkbox" disabled={blocked||busy} checked={!blocked&&ids.includes(item.id)} onChange={e=>
                  setIds(e.target.checked?[...ids,item.id]:ids.filter(id=>id!==item.id))}/>
                <span><b>{sourceLabels[item.id]??label(item.id)}</b>
                  {!altered&&item.target&&item.target!==item.id&&<small className="mv-target">{w("target")} · {label(item.target)}</small>}
                  <small>{altered?w("checkNames"):item.blocked?w("unsupported"):blocked?w("occupied"):
                    w("counts").split("|").map((name,i)=>[item.nodes,item.threads,item.bookmarks][i]+" "+name).join(" · ")}</small>
                </span>
              </label>
              {preview?.multi&&(blocked||edited)&&<div className="mv-rename">
                <button type="button" className="st-link" disabled={busy} onClick={()=>{
                  const next={...edits};
                  if(edited)delete next[item.id];
                  else next[item.id]=((item.id.split(":")[1]??"local").replace(/[^a-z0-9-]/g,"").slice(0,12)||"local")+"-copy";
                  setProblem("");setEdits(next);
                }}>{w(edited?"restoreName":"saveAs")}</button>
                {edited&&<>
                  <label><span>{w("newName")}</span>
                    <input type="text" aria-invalid={invalidName(item.id,edits[item.id])} value={edits[item.id]} maxLength={17}
                      disabled={busy} onChange={e=>{setProblem("");setEdits({...edits,[item.id]:e.target.value});}}
                      autoComplete="off" autoCapitalize="none" spellCheck="false"/>
                  </label>
                  {invalidName(item.id,edits[item.id])&&<small className="st-danger">{w("naming")}</small>}
                  {!sample&&!item.id.startsWith("shared:")&&<small>{w("privateHint")}</small>}
                </>}
              </div>}
            </div>;
          })}
        </div>}
        {!preview&&<><label>{w("protection")}<input type="password" disabled={busy} autoComplete="off" value={pass}
          minLength={10} maxLength={512} onChange={e=>{setProblem("");setPass(e.target.value);}}/></label>
          {send&&<label>{w("repeat")}<input type="password" disabled={busy} autoComplete="off" value={second} minLength={10} maxLength={512}
            onChange={e=>setSecond(e.target.value)}/></label>}
          {send&&second&&second!==pass&&<p className="st-danger">{w("password")}</p>}
        </>}
      </>}
      {draftIssue&&<p role="alert" className="st-danger">{t("saveFailed")}</p>}
      {problem&&<p role="alert" className="st-danger">{problem}</p>}
      <div className="st-controls">
        {saved||result?<>
          {result&&!!Object.keys(result.issues).length&&<button type="button" disabled={busy} className="st-soft" onClick={()=>void recheck()}>
            <RefreshCw size={15}/>{busy?t("sync"):w("recheck")}</button>}
          <button type="button" className="st-primary" disabled={busy} onClick={close}>{t("done")}</button>
        </>:<>
          <button type="button" className="st-soft" disabled={busy} onClick={()=>preview?reset(false):close()}>{t(preview?"back":"cancel")}</button>
          <button type="submit" className="st-primary" disabled={busy||!valid||loading}>
            <LockKeyhole size={16}/>{busy?t("sync"):send?w("download"):dirty?w("checkNames"):preview?w("receive")+" · "+ids.length:t("preview")}</button>
        </>}
      </div>
    </form>
  </Dialog>;
}
