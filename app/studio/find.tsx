"use client";
import {useEffect,useState} from "react";
import {Bookmark,ChevronRight,LoaderCircle,Search,SlidersHorizontal} from "lucide-react";
import {memoryTargets} from "../memory-group-model";
import type {Hit} from "../lib/studio-search";
import {useStudio} from "./state";
import {Avatar,Dialog,nameOf} from "./ui";
import {post} from "./spaces";
import type {Selection} from "./threads";
import type {Thread} from "./model";

export type FindOptions={query?:string;thread?:Selection;saved?:boolean;group:string};
type Located=Hit&{group:string};
type Page={hits:Hit[];cursor:number|null};
type Props={initial:FindOptions;close:()=>void;open:(row:Selection,node:string)=>void};
function boundary(date:string,through=false){
  if(!date)return;
  const d=new Date(date+"T00:00:00");
  if(!Number.isFinite(d.getTime()))return;
  if(through)d.setDate(d.getDate()+1);
  return d.toISOString();
}
function highlight(text:string,query:string){
  const value=query.trim(),i=text.toLowerCase().indexOf(value.toLowerCase());
  if(!value||i<0)return text;
  return <>{text.slice(0,i)}<mark>{text.slice(i,i+value.length)}</mark>{text.slice(i+value.length)}</>;
}
export function FindDialog({initial,close,open}:Props){
  const {t,lang,spaces,stores,token,baseGroup}=useStudio();
  const [query,setQuery]=useState(initial.query??"");
  const [scope,setScope]=useState(initial.thread?"@thread":initial.group||"@all");
  const [saved,setSaved]=useState(!!initial.saved);
  const [filters,setFilters]=useState(false);
  const [author,setAuthor]=useState("");
  const [state,setState]=useState("");
  const [from,setFrom]=useState(""),[to,setTo]=useState("");
  const [hits,setHits]=useState<Located[]>([]);
  const [busy,setBusy]=useState(false),[failed,setFailed]=useState(false);
  const [locating,setLocating]=useState(false);
  const [cursors,setCursors]=useState<Map<string,number>>(new Map());
  const [page,setPage]=useState(0);
  const available=["",...stores];
  const identity=JSON.stringify(available);
  const storeName=(name:string)=>spaces.find(s=>s.name===name)?.label??(name?"#"+name:baseGroup?"#"+baseGroup:t("private"));
  const selected=scope==="@thread"?[initial.thread!.group]:scope==="@all"?available:[scope];
  const key=JSON.stringify([identity,scope,query,saved,author,state,from,to]);
  const [showing,setShowing]=useState("");
  const valid=!from||!to||from<=to;
  useEffect(()=>{
    const ctl=new AbortController();
    const restart=key!==showing||!page;
    if(restart){setHits([]);setFailed(false);setCursors(new Map());}
    if(!valid){setBusy(false);return;}
    setBusy(true);
    const search=async()=>{
      let partial=false;
      const next=new Map<string,number>();
      const found:Located[]=[];
      const groups=restart?selected:[...cursors.keys()];
      for(let i=0;i<groups.length;i+=3){
        await Promise.all(groups.slice(i,i+3).map(async group=>{
          let cursor=restart?undefined:cursors.get(group);
          try{
            // Continue past full scan windows with no matches. Yield at
            // every page so closing or changing the query aborts promptly.
            let scannedPages=0;
            while(!ctl.signal.aborted){
              const result:Page=await post("studio",{action:"find",query,group,cursor,
                id:scope==="@thread"?initial.thread?.id:undefined,author:author||undefined,
                state:state||undefined,from:boundary(from),to:boundary(to,true),saved},token,ctl.signal);
              found.push(...result.hits.map(hit=>({...hit,group})));
              if(!result.cursor)break;
              cursor=result.cursor;
              if(result.hits.length||++scannedPages>=20){next.set(group,cursor);break;}
            }
          }catch{partial=true;}
        }));
        if(ctl.signal.aborted)return;
      }
      setShowing(key);setFailed(old=>partial||(!restart&&old));setCursors(next);
      setHits(old=>[...new Map([...(restart?[]:old),...found].map(r=>[r.group+":"+r.node,r])).values()]
        .sort((a,b)=>b.at.localeCompare(a.at)||b.node.localeCompare(a.node)));
      setBusy(false);
    };
    const timer=setTimeout(()=>void search(),restart?190:0);
    return()=>{clearTimeout(timer);ctl.abort();};
  },[key,token,page,valid]);
  async function locate(hit:Located){
    setLocating(true);
    try{
      const data=await post<{threads:Thread[]}>("studio",{action:"list",only:hit.id,group:hit.group},token);
      const row=data.threads.find(r=>r.id===hit.id);
      if(!row)throw Error("conflict");
      open({...row,group:hit.group},hit.node);
    }catch{setFailed(true);}finally{setLocating(false);}
  }
  return <Dialog t={t} title={t("fullSearch")} close={close} busy={locating} wide>
    <div className="st-form st-find">
      <div className="st-search"><Search size={16}/><input autoFocus type="search" maxLength={320} aria-label={t("searchHint")} placeholder={t("searchHint")}
        value={query} onChange={e=>setQuery(e.target.value)}/>{busy&&<LoaderCircle className="st-spin" size={16}/>}</div>
      <div className="st-filter-row">
        <select value={scope} aria-label={t("scope")} onChange={e=>setScope(e.target.value)}>
          {initial.thread&&<option value="@thread">{t("thisThread")}</option>}
          <option value="@all">{t("openStores")} · {available.length}</option>
          {available.map(g=><option key={g} value={g}>{storeName(g)}</option>)}
        </select>
        <button className="st-soft" aria-pressed={saved} title={t("starred")} aria-label={t("starred")} onClick={()=>setSaved(!saved)}><Bookmark size={16} fill={saved?"currentColor":"none"}/></button>
        <button className="st-soft" aria-pressed={filters||!!(author||state||from||to)} onClick={()=>setFilters(!filters)}><SlidersHorizontal size={15}/>{t("filters")}</button>
      </div>
      {filters&&<div className="st-find-filters">
        <label>{t("source")}<select value={author} onChange={e=>setAuthor(e.target.value)}>
          <option value="">{t("all")}</option><option value="me">{t("me")}</option><option value="mcp">MCP</option>
          {memoryTargets.map(([id,label])=><option value={id} key={id}>{label}</option>)}
        </select></label>
        <label>{t("library")}<select value={state} onChange={e=>setState(e.target.value)}>
          <option value="">{t("all")}</option>{(["inbox","pinned","archive","trash"] as const).map(i=><option key={i} value={i}>{t(i)}</option>)}
        </select></label>
        <label>{t("fromDate")}<input type="date" value={from} max={to||undefined} onChange={e=>setFrom(e.target.value)}/></label>
        <label>{t("toDate")}<input type="date" value={to} min={from||undefined} onChange={e=>setTo(e.target.value)}/></label>
        <button className="st-link" onClick={()=>{setAuthor("");setFrom("");setTo("");setState("");setSaved(false);}}>{t("clearFilters")}</button>
      </div>}
      <div className="st-between"><small>{t("openStores")} · {selected.length}{!!(!baseGroup&&spaces.length>stores.length)&&"　"+t("unopened")+" · "+(spaces.length-stores.length)}</small>
        <small role="status">{hits.length}{cursors.size?"+":""} {t("notes")}</small></div>
      {failed&&<p className="st-danger" role="alert">{t("partial")}</p>}
      <div className="st-hits" aria-busy={busy}>
        {!hits.length&&!busy&&!cursors.size&&<p className="st-list-empty">{t(valid?"noMatch":"invalid")}</p>}
        {hits.map(hit=><button key={hit.group+":"+hit.node} disabled={locating} className="st-hit" onClick={()=>locate(hit)} title={t("showInThread")}>
          <Avatar id={hit.author} size={29}/>
          <div><strong>{hit.title||t("feed")}</strong>
            <p>{highlight(hit.snippet,query)}</p>
            <small>{storeName(hit.group)} · {nameOf(hit.author,t)} · {new Date(hit.at).toLocaleDateString(lang)}{hit.paused?" · "+t("paused"):""}</small></div>
          {hit.saved?<Bookmark fill="currentColor" size={14}/>:<ChevronRight size={15}/>}
        </button>)}
        {!!cursors.size&&<button className="st-link st-load" disabled={busy} onClick={()=>setPage(n=>n+1)}>{t("moreResults")}</button>}
      </div>
    </div>
  </Dialog>;
}
