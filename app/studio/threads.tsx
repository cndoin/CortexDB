"use client";
import {useCallback,useEffect,useRef,useState} from "react";
import {ArrowDownWideNarrow,ArrowUpWideNarrow,FileUp,MessageSquare,MessagesSquare,Pin,Plus,RefreshCw,Search,X} from "lucide-react";
import {type Thread} from "./model";
import {colors,post} from "./spaces";
import {useStudio,type Location} from "./state";
import {IconButton,Stack} from "./ui";
import {ThreadPane} from "./viewer";
import {TranscriptDialog,type Launch} from "./transcript";
export type {Launch};
export type Selection=Thread&{group:string};
export const keyOf=(r:Selection)=>r.group+":"+r.id;
export function relativeDate(at:string,lang:string,today:string,yesterday:string,clock=false){
  const date=new Date(at),now=new Date();
  if(Number.isNaN(+date))return "";
  if(date.toDateString()===now.toDateString())return clock?date.toLocaleTimeString(lang,{hour:"2-digit",minute:"2-digit"}):today;
  now.setDate(now.getDate()-1);
  return date.toDateString()===now.toDateString()?yesterday:date.toLocaleDateString(lang,{month:"short",day:"numeric",...(date.getFullYear()!==now.getFullYear()?{year:"numeric"}:{})});
}
type Props={scope:Location;stores:string[];start:Launch|null;launch:(arg:Launch|null)=>void;onCount:(n:string|null)=>void;openStore:(name:string)=>void;drafts:Map<string,string>};
type List={threads:Thread[];more:boolean};
export function Conversations({scope,stores,start,launch,onCount,openStore,drafts}:Props){
  const {t,lang,spaces,token,go,edit,baseGroup,readOnly}=useStudio();
  const [all,setAll]=useState<Selection[]>([]);
  const [version,setVersion]=useState(0);
  const [chosen,setChosen]=useState("");
  const [awaiting,setAwaiting]=useState("");
  const [filter,setFilter]=useState("");
  const [reverse,setReverse]=useState(false);
  const [ready,setReady]=useState(false);
  const [more,setMore]=useState(false);
  const [pages,setPages]=useState(1);
  const [failed,setFailed]=useState(false);
  const [detail,setDetail]=useState(false);
  const [single,setSingle]=useState(false);
  const list=useRef<HTMLInputElement>(null);
  const visibleStores=JSON.stringify(["",...stores]);
  const refresh=useCallback(()=>setVersion(n=>n+1),[]);
  const latest=useRef("");
  useEffect(()=>{
    let stop=false;let timer:ReturnType<typeof setTimeout>|undefined;
    const ctl=new AbortController();
    async function load(){
      try{
        if(!document.hidden){
          const names=JSON.parse(visibleStores) as string[];
          const result:Selection[]=[];
          let more=false,failed=false;
          // Bounded fanout keeps a large set of open projects responsive.
          for(let i=0;i<names.length;i+=3){
            await Promise.all(names.slice(i,i+3).map(async group=>{
              try{
                for(let page=0;page<pages;page++){
                  const data=await post<List>("studio",{action:"list",group,offset:page*100},token,ctl.signal);
                  result.push(...data.threads.map(item=>({...item,group})));
                  if(!data.more)break;if(page+1===pages)more=true;
                }
              }catch{failed=true;}
            }));
            if(stop)return;
          }
          if(!stop){
            setMore(more);setFailed(failed);setReady(true);
            // Page boundaries can shift if a new message arrives between requests.
            const sorted=[...new Map(result.map(row=>[keyOf(row),row])).values()]
              .sort((a,b)=>Number(b.pinned)-Number(a.pinned)||b.at.localeCompare(a.at)||keyOf(a).localeCompare(keyOf(b)));
            const next=JSON.stringify(sorted);
            if(latest.current!==next){setAll(sorted);latest.current=next;}
            onCount(failed?null:String(sorted.filter(item=>item.state==="inbox").length)+(more?"+":""));
            if(awaiting&&sorted.some(row=>keyOf(row)===awaiting))setAwaiting("");
          }
        }
      }finally{if(!stop)timer=setTimeout(load,12000);}
    }
    void load();
    return()=>{stop=true;clearTimeout(timer);ctl.abort();};
  },[visibleStores,version,pages,token,onCount,awaiting]);
  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"&&!document.querySelector("dialog[open]")){
        e.preventDefault();setSingle(false);setDetail(false);requestAnimationFrame(()=>list.current?.focus());
      }
    };
    window.addEventListener("keydown",onKey);return()=>window.removeEventListener("keydown",onKey);
  },[]);
  const {group,view}=scope;
  const prev=useRef(scope);
  useEffect(()=>{
    if(prev.current!==scope){
      setFilter("");setSingle(false);
      if(!moving.current){setDetail(false);setChosen("");setAwaiting("");}
      moving.current=false;prev.current=scope;
    }
  },[scope]);
  const moving=useRef(false);
  const space=spaces.find(s=>s.name===group);
  const rows=all.filter(item=>(!group||group===item.group)&&
    (view==="pinned"?item.pinned&&item.state==="inbox":item.state===view)&&
    (!filter||(item.title+" "+item.preview).toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase())));
  if(reverse)rows.sort((a,b)=>Number(b.pinned)-Number(a.pinned)||a.at.localeCompare(b.at)||keyOf(a).localeCompare(keyOf(b)));
  // A background poll may reorder rows while the user is typing. Keep the
  // initial selection just as stable as a manually selected conversation.
  const active=rows.find(item=>keyOf(item)===chosen)??(!awaiting&&!(failed&&chosen)?rows[0]:undefined);
  useEffect(()=>{
    if(active&&keyOf(active)!==chosen)setChosen(keyOf(active));
  },[active,chosen]);
  function created(id:string,target:string){
    if(target)openStore(target);
    moving.current=true;
    go("inbox",target);setChosen(target+":"+id);setAwaiting(target+":"+id);setDetail(true);setFilter("");launch(null);refresh();
  }
  function create(){launch({kind:"start",group});}
  const upload=()=>launch({kind:"import",group});
  return <div className="st-chats" data-detail={!!active&&detail} data-single={!!active&&single}>
    <div className="st-list">
      <div className="st-list-head">
        <div className="st-between"><h1>{space?.label??t(view)}</h1><div className="st-icons">
          {!readOnly&&<IconButton label={t("import")} action={upload}><FileUp size={17}/></IconButton>}
          <IconButton label={t("sort")+" · "+t(reverse?"oldest":"latest")} action={()=>setReverse(!reverse)}>
            {reverse?<ArrowUpWideNarrow size={18}/>:<ArrowDownWideNarrow size={18}/>}
          </IconButton>
        </div></div>
        <div className="st-search"><Search size={16}/><input ref={list} aria-label={t("search")} placeholder={t("search")} value={filter}
          onChange={event=>{setFilter(event.target.value);setChosen("");setAwaiting("");}}/>
          {filter?<button aria-label={t("close")} onClick={()=>setFilter("")}><X size={15}/></button>:<kbd>{/Mac|iPhone|iPad/.test(navigator.platform)?"⌘":"Ctrl"} K</kbd>}
        </div>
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
              onClick={()=>{setAwaiting("");setChosen(keyOf(item));setDetail(true);}}>
              <span className="st-between"><b>{item.pinned&&<Pin size={12} fill="currentColor"/>}{item.title||t("feed")}</b><time>{relativeDate(item.at,lang,t("today"),t("yesterday"),true)}</time></span>
              <span className="st-preview">{item.preview||t("first")}</span>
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
    {active?<ThreadPane drafts={drafts} thread={active} key={keyOf(active)} refresh={refresh} back={()=>setDetail(false)}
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
    {start&&<TranscriptDialog data={start} close={()=>launch(null)} created={created}/>}
  </div>;
}
