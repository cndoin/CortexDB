"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {ArrowDownWideNarrow,ArrowUpWideNarrow,FileUp,MessageSquare,MessagesSquare,Pin,Plus,RefreshCw,Search,X} from "lucide-react";
import {type Thread} from "./model";
import type {Drafts} from "./drafts";
import {colors,post} from "./spaces";
import {useStudio,type Location} from "./state";
import {IconButton,Stack} from "./ui";
import {ThreadPane} from "./viewer";
import {FindDialog,type FindOptions} from "./find";
import {TranscriptDialog,type Launch} from "./transcript";
export type {Launch};
export type Selection=Thread&{group:string;stamp?:string};
export const keyOf=(r:Selection)=>r.group+":"+r.id;
export function relativeDate(at:string,lang:string,today:string,yesterday:string,clock=false){
  const date=new Date(at),now=new Date();
  if(Number.isNaN(+date))return "";
  if(date.toDateString()===now.toDateString())return clock?date.toLocaleTimeString(lang,{hour:"2-digit",minute:"2-digit"}):today;
  now.setDate(now.getDate()-1);
  return date.toDateString()===now.toDateString()?yesterday:date.toLocaleDateString(lang,{month:"short",day:"numeric",...(date.getFullYear()!==now.getFullYear()?{year:"numeric"}:{})});
}
type Props={origin:{row:Selection;node:string}|null;consumed:()=>void;scope:Location;stores:string[];start:Launch|null;launch:(arg:Launch|null)=>void;onCount:(n:string|null)=>void;openStore:(name:string)=>void;drafts:Drafts};
type List={threads:Thread[];more:boolean;stamp:string;nextChange?:number};
export function Conversations({origin,consumed,scope,stores,start,launch,onCount,openStore,drafts}:Props){
  const {t,lang,spaces,token,go,edit,baseGroup,readOnly}=useStudio();
  const [all,setAll]=useState<Selection[]>([]);
  const [version,setVersion]=useState(0);
  const [chosen,setChosen]=useState(()=>drafts.restored);
  const [awaiting,setAwaiting]=useState("");
  const [filter,setFilter]=useState("");
  const [reverse,setReverse]=useState(false);
  const [ready,setReady]=useState(false);
  const [more,setMore]=useState(false);
  const [pages,setPages]=useState(1);
  const [failed,setFailed]=useState(false);
  const [detail,setDetail]=useState(()=>!!drafts.restored);
  const [single,setSingle]=useState(false);
  const [find,setFind]=useState<FindOptions|null>(null);
  const [jump,setJump]=useState<{row:Selection;node:string}|null>(null);
  const list=useRef<HTMLInputElement>(null);
  const visibleStores=JSON.stringify(["",...stores]);
  const refresh=useCallback(()=>setVersion(n=>n+1),[]);
  const latest=useRef("");
  const chosenRef=useRef(chosen);
  chosenRef.current=chosen;
  useEffect(()=>{
    let stop=false,timer:ReturnType<typeof setTimeout>|undefined,inFlight=false;
    const ctl=new AbortController();
    const names=JSON.parse(visibleStores) as string[];
    type Snapshot={rows:Selection[];stamp:string;expires:number;more:boolean};
    const cache=new Map<string,Snapshot>();
    async function load(force=false){
      if(inFlight||stop)return;
      inFlight=true;clearTimeout(timer);
      try{
        if(document.hidden||window.location.pathname==="/")return;
        let stamps:string[]=[];
        if(!force&&cache.size){
          // One small request checks all open stores. No message bodies,
          // no SQLite service for each unchanged secondary store.
          const check=await post<{stamps:string[]}>("studio",{action:"pulse",groups:names},token,ctl.signal);
          stamps=check.stamps;
        }
        let failed=false;
        for(let i=0;i<names.length;i+=3){
          await Promise.all(names.slice(i,i+3).map(async(group,k)=>{
            const last=cache.get(group);
            if(!force&&last&&last.stamp===stamps[i+k]&&Date.now()<last.expires)return;
            try{
              const rows:Selection[]=[];
              let more=false,stamp="",expires=Date.now()+75_000;
              const consume=(data:List)=>{
                stamp=stamp||data.stamp;
                if(data.nextChange)expires=Math.min(expires,data.nextChange);
                rows.push(...data.threads.map(item=>({...item,group,stamp:data.stamp})));
              };
              for(let page=0;page<pages;page++){
                const data=await post<List>("studio",{action:"list",group,offset:page*100},token,ctl.signal);
                consume(data);more=data.more;
                if(!data.more)break;
              }
              // An open draft or search hit may be well beyond the first
              // page. Keep its exact session, never substitute a new one.
              const target=chosenRef.current;
              if(more&&target.startsWith(group+":")&&!rows.some(r=>keyOf(r)===target)){
                consume(await post<List>("studio",{action:"list",group,only:target.slice(group.length+1)},token,ctl.signal));
              }
              cache.set(group,{rows,more,stamp,expires});
            }catch{failed=true;cache.delete(group);}
          }));
          if(stop)return;
        }
        const result=[...cache.values()].flatMap(v=>v.rows);
        const more=[...cache.values()].some(v=>v.more);
        setMore(more);setFailed(failed);setReady(true);
        const sorted=[...new Map(result.map(row=>[keyOf(row),row])).values()]
          .sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.at.localeCompare(a.at)||keyOf(a).localeCompare(keyOf(b)));
        const next=JSON.stringify(sorted);
        if(latest.current!==next){setAll(sorted);latest.current=next;}
        onCount(failed?null:String(sorted.filter(item=>item.state==="inbox").length)+(more?"+":""));
        if(awaiting&&sorted.some(row=>keyOf(row)===awaiting))setAwaiting("");
      }catch{
        if(!stop){
          cache.clear();latest.current="";setAll([]);setFailed(true);setReady(true);onCount(null);
        }
      }finally{
        inFlight=false;
        if(!stop)timer=setTimeout(()=>void load(),12000);
      }
    }
    const resume=()=>{if(!document.hidden)void load(true);};
    document.addEventListener("visibilitychange",resume);
    window.addEventListener("studio-resume",resume);
    void load();
    return()=>{stop=true;clearTimeout(timer);ctl.abort();document.removeEventListener("visibilitychange",resume);window.removeEventListener("studio-resume",resume);};
  },[visibleStores,version,pages,token,onCount,awaiting]);
  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if(window.location.pathname!=="/"&&(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"&&!document.querySelector("dialog[open]")){
        e.preventDefault();setFind({group:scope.group,query:filter});
      }
    };
    window.addEventListener("keydown",onKey);return()=>window.removeEventListener("keydown",onKey);
  },[scope.group,filter]);
  const {group,view}=scope;
  const prev=useRef(scope);
  useEffect(()=>{
    if(prev.current!==scope){
      setFilter("");setSingle(false);
      if(!moving.current){setDetail(false);setChosen("");setAwaiting("");setJump(null);}
      moving.current=false;prev.current=scope;
    }
  },[scope]);
  const moving=useRef(false);
  useEffect(()=>{
    if(origin){locate(origin.row,origin.node);consumed();}
  },[origin]);
  const space=spaces.find(s=>s.name===group);
  const pool=jump&&!failed&&!all.some(r=>keyOf(r)===keyOf(jump.row))?[jump.row,...all]:all;
  const rows=pool.filter(item=>(!group||group===item.group)&&
    (view==="pinned"?item.pinned&&item.state==="inbox":item.state===view)&&
    (!filter||(item.title+" "+item.preview).toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())));
  if(reverse)rows.sort((a,b)=>Number(b.pinned)-Number(a.pinned)||a.at.localeCompare(b.at)||keyOf(a).localeCompare(keyOf(b)));
  // A background poll may reorder rows while the user is typing. Keep the
  // initial selection just as stable as a manually selected conversation.
  const active=rows.find(item=>keyOf(item)===chosen)??(!awaiting&&!(failed&&chosen)&&!(chosen&&drafts.restored===chosen)?rows[0]:undefined);
  useEffect(()=>{
    if(active){
      if(keyOf(active)!==chosen)setChosen(keyOf(active));
      drafts.restored="";
    }
  },[active,chosen,drafts]);
  function created(id:string,target:string){
    if(target)openStore(target);
    setJump(null);
    moving.current=true;
    go("inbox",target);setChosen(target+":"+id);setAwaiting(target+":"+id);setDetail(true);setFilter("");launch(null);refresh();
  }
  function create(){launch({kind:"start",group});}
  const upload=()=>launch({kind:"import",group});
  function locate(row:Selection,node:string){
    moving.current=true;
    setFind(null);setFilter("");setAwaiting("");setChosen(keyOf(row));
    setJump({row,node});go(row.state,row.group);setDetail(true);
  }
  return <div className="st-chats" data-detail={!!active&&detail} data-single={!!active&&single}>
    <div className="st-list">
      <div className="st-list-head">
        <div className="st-between"><h1>{space?.label??t(view)}</h1><div className="st-icons">
          {!readOnly&&<IconButton label={t("import")} action={upload}><FileUp size={17}/></IconButton>}
          <IconButton label={t("sort")+" · "+t(reverse?"oldest":"latest")} action={()=>setReverse(!reverse)}>
            {reverse?<ArrowUpWideNarrow size={18}/>:<ArrowDownWideNarrow size={18}/>}
          </IconButton>
        </div></div>
        <div className="st-search"><button title={t("fullSearch")} aria-label={t("fullSearch")} onClick={()=>setFind({group,query:filter})}><Search size={16}/></button>
          <input ref={list} aria-label={t("search")} placeholder={t("search")} value={filter}
          onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing)setFind({group,query:filter});}}
          onChange={event=>{setFilter(event.target.value);setJump(null);setChosen("");setAwaiting("");}}/>
          {filter?<button aria-label={t("close")} onClick={()=>setFilter("")}><X size={15}/></button>:<kbd>{/Mac|iPhone|iPad/.test(navigator.platform)?"⌘":"Ctrl"} K</kbd>}
        </div>
        {filter&&<button className="st-link st-more-find" onClick={()=>setFind({group,query:filter})}><Search size={14}/>{t("fullSearch")} ↵</button>}
        {failed&&<button role="alert" className="st-link st-danger" onClick={refresh}>{t("retry")}<RefreshCw size={14}/></button>}
      </div>
      <div className="st-list-scroll" key={view+group}>
        {!ready?<div className="st-skeleton"><i/><i/><i/></div>:!rows.length?<p className="st-list-empty">{t(failed?"error":awaiting?"sync":filter?"noMatch":"empty")}</p>:null}
        {rows.map((item,i)=>{
          const s=spaces.find(x=>x.name===item.group);
          const day=relativeDate(item.at,lang,t("today"),t("yesterday"));
          const prior=i?rows[i-1]:null;
          const head=item.pinned&&view==="inbox"?t("pinned"):day;
          const last=prior?(prior.pinned&&view==="inbox"?t("pinned"):relativeDate(prior.at,lang,t("today"),t("yesterday"))):"";
          const agents=item.authors.filter(id=>id!=="me");
          return <div key={keyOf(item)}>
            {head!==last&&<div className="st-list-section">{head}</div>}
            <button className="st-thread" aria-current={item===active?"true":undefined}
              onClick={()=>{setAwaiting("");if(keyOf(item)!==chosen)setJump(null);setChosen(keyOf(item));setDetail(true);}}>
              <span className="st-between"><b>{item.pinned&&<Pin size={12} fill="currentColor"/>}{item.title||t("feed")}</b><time>{relativeDate(item.at,lang,t("today"),t("yesterday"),true)}</time></span>
              <span className="st-preview">{item.paused&&<em>{t("paused")} · </em>}{item.preview||t("first")}</span>
              <span className="st-between st-meta"><span className="st-inline"><i style={{background:s?colors[s.color]:"#9ca7b8"}}/>{s?.label??(baseGroup?"#"+baseGroup:t("private"))}</span>
                <span className="st-inline">{agents.length?<Stack ids={agents} size={19} max={3}/>:null}<MessageSquare size={12}/>{item.count}</span>
              </span>
            </button>
          </div>;
        })}
        {more&&<button className="st-link st-load" onClick={()=>setPages(p=>p+1)}>{t("load")}</button>}
      </div>
      {!readOnly&&<button className="st-list-foot" onClick={create}><Plus size={16}/>{t("new")}</button>}
    </div>
    {active?<ThreadPane drafts={drafts} thread={active} key={keyOf(active)} refresh={refresh} back={()=>{setDetail(false);setJump(null);}}
      jump={jump&&keyOf(jump.row)===keyOf(active)?jump:undefined}
      find={saved=>setFind({group:active.group,thread:active,saved})}
      toggle={()=>setSingle(v=>!v)} single={single} forward={launch} upload={()=>launch({kind:"import",group:active.group})}/>:<div className="st-blank st-welcome">
      <div className="st-orb"><span/><span/><span/><MessagesSquare size={39}/></div>
      <h2>{t(!ready||awaiting?"sync":filter?"noMatch":"empty")}</h2>
      <p>{t(failed?"error":readOnly?"reader":awaiting?"sync":"emptyHint")}</p>
      {!readOnly&&!awaiting&&<div className="st-inline">
        <button className="st-primary" onClick={create}><Plus size={17}/>{t("new")}</button>
        <button className="st-soft" onClick={upload}><FileUp size={16}/>{t("import")}</button>
      </div>}
      <button className="st-link" onClick={()=>space?edit(space):go("network")}>{space?t("edit"):t("network")}</button>
    </div>}
    {start&&<TranscriptDialog data={start} close={()=>{launch(null);refresh();}} created={created}/>}
    {find&&<FindDialog initial={find} close={()=>setFind(null)} open={locate}/>}
  </div>;
}
