"use client";
import {useEffect,useMemo,useRef,useState} from "react";
import dynamic from "next/dynamic";
import {Drafts} from "./drafts";
import {Archive,ArrowLeftRight,ArrowUpRight,Blocks,Check,ChevronDown,Globe2,HardDrive,
  Menu,MessagesSquare,Moon,Network,PanelLeft,Pin,Plus,Sun,Trash2,X} from "lucide-react";
import type {AgentId,MemoryGroupStatus} from "../memory-group-model";
import {StudioContext,type Location,type View} from "./state";
import {detectLanguage,languages,translate,type Language} from "./languages";
import {colors,examples,overlaySpaces,parseSpaces,post,type Space} from "./spaces";
import {IconButton,Mark} from "./ui";
import {Catalog,NetworkView,SpaceForm} from "./network";
import {AccessDialog,ConnectDialog,SetupDialog,getStatus} from "./setup";
import {takeSource} from "./return";
import {Conversations,type Launch,type Selection} from "./threads";
import {MigrationDialog} from "./migration";
type Modal={type:"edit";space?:Space}|{type:"setup";agent:AgentId;space?:Space}|{type:"connect";group?:string;resume?:string;migration?:boolean}|{type:"access";space:Space}|{type:"migration"};
type Mode={manager:boolean;sample:boolean;group:string|null;portable?:boolean;readOnly?:boolean;workspace?:string};
const Inspector=dynamic(()=>import("../client"),{ssr:false,loading:()=><div className="studio st-loading"><Mark/>CortexDB</div>});
const nav=[["inbox",MessagesSquare],["pinned",Pin],["archive",Archive],["trash",Trash2]] as const;
const views=["inbox","pinned","archive","trash","network","agents"];
const key="cortex.studio.";
function get(name:string){
  try{
    const saved=localStorage.getItem(key+name);
    if(name==="appearance")return saved??localStorage.getItem("cortexdb.theme");
    if(name==="language"&&!saved&&localStorage.getItem("cortexdb.locale")==="zh")return "zh-CN";
    return saved;
  }catch{return null;}
}
function set(name:string,value:string){try{
  localStorage.setItem(key+name,value);
  if(name==="appearance")localStorage.setItem("cortexdb.theme",value);
  if(name==="language")localStorage.setItem("cortexdb.locale",value==="zh-CN"?"zh":"en");
  return true;
}catch{return false;}}

export default function Studio(){
  const [mode,setMode]=useState<Mode|null>(null);
  const [lang,setLang]=useState<Language>("en");
  const [dark,setDark]=useState(false);
  const [compact,setCompact]=useState(false);
  const [mobile,setMobile]=useState(false);
  const [location,setLocation]=useState<Location>({view:"inbox",group:""});
  const [focus,setFocus]=useState("");
  const [drafts,setDrafts]=useState<Space[]>([]);
  const [modal,setModal]=useState<Modal|null>(null);
  const [profile,setProfile]=useState("default");
  const [token,setToken]=useState("");
  const [session,setSession]=useState(0);
  const notes=useRef(new Drafts());
  const [inspecting,setInspecting]=useState(false);
  const returnTo=useRef("/studio");
  const [snapshot,setSnapshot]=useState<MemoryGroupStatus|null>(null);
  const [notice,setNotice]=useState<{text:string;problem:boolean}|null>(null);
  const [origin,setOrigin]=useState<{row:Selection;node:string}|null>(null);
  const [pending,setPending]=useState<Launch|null>(null);
  const [broken,setBroken]=useState(false);
  const [opened,setOpened]=useState<string[]>([]);
  const [count,setCount]=useState<string|null>(null);
  const side=useRef<HTMLElement>(null);
  const t=useMemo(()=>translate(lang),[lang]);
  // Localize untouched demo names only. Never translate saved user labels.
  const demoNames=[t("demoDesign"),t("demoProduct"),t("demoResearch")];
  const spaces=overlaySpaces(mode?.sample&&drafts===examples?
    examples.map((space,i)=>({...space,label:demoNames[i]??space.label})):drafts,snapshot);
  const {view,group}=location;
  const selected=spaces.find(s=>s.name===group);
  const sample=!!mode?.sample;
  const active=focus||spaces[0]?.name||"";
  const saveKey=sample?"demo.v1":profile==="default"?"spaces.v1":"spaces.v1."+profile;
  const switchingProfile=useRef(0);
  async function selectProfile(name:string){
    if(!token||profile===name||name!=="default"&&!snapshot?.profiles?.some(p=>p.name===name))return;
    const request=++switchingProfile.current;
    try{
      const raw=get(name==="default"?"spaces.v1":"spaces.v1."+name);
      const saved=raw===null?[]:parseSpaces(raw);
      const current=await getStatus(token,name);
      if(request!==switchingProfile.current||window.location.pathname!=="/studio"||!document.querySelector(".st-net"))return;
      setProfile(name);setDrafts(saved);setSnapshot(current);setOpened([]);setFocus("");setModal(null);
    }catch(e){error(e);}
  }
  const refresh=()=>{
    const language=detectLanguage(get("language")||navigator.language);
    setLang(language);
    setDark((get("appearance")??(window.matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light"))==="dark");
    setCompact(get("compact")==="1");
    setBroken(false);
    post<Mode>("studio",{action:"mode",workspace:true}).then(value=>{
      const id=value.sample?"demo.v1":"spaces.v1";
      const raw=get(id);
      let saved=value.sample?examples:[];
      if(raw!==null){
        try{saved=parseSpaces(raw);}
        catch{
          if(!set(id+".backup."+Date.now(),raw)||!set(id,JSON.stringify(saved)))throw Error("storage");
          notify(translate(language)("recovered"),true);
        }
      }
      const store=notes.current=new Drafts(value.workspace);
      if(store.restored&&!window.location.hash){
        const target=store.restored.split(":")[0];
        if(!target||!value.group&&saved.some(s=>s.name===target)){
          setLocation({view:"inbox",group:target});
          if(target&&!value.sample)setModal({type:"connect",group:target});
        }else store.restored="";
      }
      setDrafts(saved);setMode(value);
    }).catch(()=>setBroken(true));
  };
  useEffect(()=>{
    refresh();
    const route=()=>{
      if(window.location.pathname==="/"||returnTo.current===window.location.pathname+window.location.hash&&document.querySelector(".inspector"))return;
      const fragment=window.location.hash.slice(1);
      setLocation({view:(views.includes(fragment)?fragment:"inbox") as View,group:""});
      setMobile(false);setPending(null);setModal(null);
    };
    const pop=()=>{
      const inspect=window.location.pathname==="/";
      setInspecting(inspect);
      if(!inspect){
        setLang(detectLanguage(get("language")||navigator.language));
        setDark((get("appearance")??(window.matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light"))==="dark");
        requestAnimationFrame(()=>window.dispatchEvent(new Event("studio-resume")));
      }
    };
    const leave=(event:BeforeUnloadEvent)=>{
      if(notes.current.unsaved){event.preventDefault();event.returnValue=true;}
    };
    window.addEventListener("beforeunload",leave);
    window.addEventListener("popstate",pop);
    const timer=setInterval(()=>notes.current.purge(),30000);
    route();window.addEventListener("hashchange",route);
    return()=>{window.removeEventListener("hashchange",route);window.removeEventListener("popstate",pop);
      window.removeEventListener("beforeunload",leave);clearInterval(timer);};
  },[]);
  useEffect(()=>{
    if(inspecting)return;
    document.documentElement.lang=lang;
    document.documentElement.dataset.theme=dark?"dark":"light";
  },[lang,dark,inspecting]);
  useEffect(()=>{document.title="CortexDB · "+(inspecting?"Inspector":"Studio");},[inspecting]);
  useEffect(()=>{if(!notice)return;const timer=setTimeout(()=>setNotice(null),3600);return()=>clearTimeout(timer);},[notice]);
  useEffect(()=>{
    if(!mobile)return;
    const desktop=window.matchMedia("(min-width: 901px)");
    const resize=()=>{if(desktop.matches)setMobile(false);};
    desktop.addEventListener("change",resize);resize();
    const keydown=(e:KeyboardEvent)=>{if(e.key==="Escape")setMobile(false);};
    document.addEventListener("keydown",keydown);side.current?.querySelector("button")?.focus();
    return()=>{desktop.removeEventListener("change",resize);document.removeEventListener("keydown",keydown);};
  },[mobile]);
  function go(view:View,group=""){
    setMobile(false);setPending(null);setModal(null);
    if(group&&mode?.group){
      if(group!==mode.group){notify(t("singleStore"),true);return;}
      group="";
    }
    if(group){
      setFocus(group);
      if(!token&&!sample){setModal({type:"connect",group});return;}
      setOpened(old=>old.includes(group)?old:[...old,group]);
    }
    setLocation({view,group});
    history.replaceState(null,"",window.location.pathname+(view==="inbox"?"":"#"+view));
  }
  useEffect(()=>{
    if(!mode||inspecting)return;
    const source=takeSource();
    if(!source)return;
    let current=true;
    const clear=()=>{current=false;};
    window.addEventListener("pointerdown",clear,{once:true});
    void (async()=>{
      try{
        const {id,node}=await post<{id:string;node:string}>("studio",{action:"locate",group:"",node:source});
        const {threads}=await post<{threads:Selection[]}>("studio",{action:"list",group:"",only:id});
        const item=threads.find(row=>row.id===id);
        if(!item)throw Error("missing");
        if(current){
          go(item.state);setOrigin({row:{...item,group:""},node});
          if(source!==node)notify(t("showingLatest"));
        }
      }catch{if(current)notify(t("originMissing"),true);}
      finally{window.removeEventListener("pointerdown",clear);}
    })();
    return clear;
  },[mode,inspecting]);
  function newChat(){go("inbox",group);setPending({kind:"start",group});}
  function notify(message:string,problem=false){setNotice({text:message,problem});}
  function error(e:unknown){
    const msg=e instanceof Error?e.message:"";
    notify(t(msg==="invalid"||msg==="size"||msg==="locked"||msg==="conflict"?msg:"error"),true);
  }
  async function copy(value:string){
    try{await navigator.clipboard.writeText(value);notify(t("copied"));}catch{notify(t("error"),true);}
  }
  function persist(items:Space[]){
    try{const raw=JSON.stringify(items);parseSpaces(raw);if(!set(saveKey,raw))return false;setDrafts(items);notify(t("savedDraft"));return true;}
    catch{return false;}
  }
  function restoreSpaces(incoming:Space[]){
    // The database may already have been restored even if storing the browser
    // draft fails. Refresh the current library independently of that outcome.
    setSession(n=>n+1);setCount(null);
    if(!incoming.length)return true;
    try{
      const raw=localStorage.getItem(key+saveKey);
      const merged=raw===null?drafts.slice():parseSpaces(raw);
      const known=new Set(merged.map(s=>s.name));
      for(const space of incoming){
        if(known.has(space.name))continue;
        known.add(space.name);
        merged.push({...space,removed:[]});
      }
      const value=JSON.stringify(merged);
      const validated=parseSpaces(value);
      if(!set(saveKey,value))return false;
      setDrafts(validated);return true;
    }catch{return false;}
  }
  function save(s:Space){
    if(!persist(drafts.some(d=>d.name===s.name)?drafts.map(d=>d.name===s.name?s:d):[...drafts,s]))return false;
    setFocus(s.name);return true;
  }
  function remove(name:string){
    if(!persist(drafts.filter(d=>d.name!==name)))return false;
    setFocus("");setOpened(old=>old.filter(s=>s!==name));
    if(group===name)go("inbox");return true;
  }
  function forget(){
    if(notes.current.size&&!window.confirm(t("draftLeave")))return;
    if(profile!=="default"){
      try{setDrafts(parseSpaces(get("spaces.v1")??"[]"));}catch{setDrafts([]);}
      setProfile("default");setFocus("");
    }
    switchingProfile.current++;
    setToken("");setSnapshot(null);setOpened([]);setCount(null);setSession(n=>n+1);
    notes.current.clear();go("inbox");
  }
  function connected(status:MemoryGroupStatus){
    if(modal?.type==="connect"){
      if(modal.migration){setModal({type:"migration"});return;}
      if(modal.group){
        const destination=modal.group;
        setOpened(old=>old.includes(destination)?old:[...old,destination]);
        setLocation({view:"inbox",group:destination});
        history.replaceState(null,"",window.location.pathname);
      }else if(modal.resume){
        const space=overlaySpaces(drafts,status).find(s=>s.name===modal.resume);
        if(space){setModal({type:"access",space});return;}
      }
    }
    setModal(null);
  }
  const connect=()=>{setMobile(false);setModal({type:"connect",resume:modal?.type==="access"?modal.space.name:undefined,migration:modal?.type==="migration"});};
  const edit=(space?:Space)=>{setMobile(false);setModal({type:"edit",space});};
  const setup=(agent:AgentId,space?:Space)=>setModal({type:"setup",agent,space});
  const access=(space:Space)=>setModal({type:"access",space});
  const close=()=>setModal(modal?.type==="connect"&&modal.migration?{type:"migration"}:null);
  const toggle=()=>{setCompact(!compact);set("compact",compact?"0":"1");};
  const stores=sample?spaces.map(s=>s.name):token?opened.filter(n=>spaces.some(s=>s.name===n)):[];
  if(!mode)return <div className="studio st-loading" data-night={dark}><Mark/>{broken?<button onClick={refresh}>{t("retry")}</button>:"CortexDB"}</div>;
  return <StudioContext.Provider value={{t,lang,spaces,stores,profile,selectProfile,active,focusSpace:setFocus,sample,token,status:snapshot,
    restoreSpaces,portable:!!mode.portable,readOnly:!!mode.readOnly,
    baseGroup:mode.group,manager:mode.manager,setStatus:(s,code)=>{switchingProfile.current++;setSnapshot(s);setToken(code);},notify,error,copy,save,remove,edit,setup,connect,access,go}}>
    <div className="studio" data-night={dark} data-small={compact} data-menu={mobile} style={inspecting?{display:"none"}:undefined} inert={inspecting}>
      {mobile&&<button className="st-veil" onClick={()=>setMobile(false)} aria-label={t("close")}/>}
      <aside className="st-side" ref={side} aria-label={t("menu")}>
        <div className="st-brand">
          <button className="st-wordmark" onClick={()=>go("inbox")}><Mark/><span>CortexDB</span></button>
          <IconButton action={toggle} label={t("menu")} extra="st-desktop"><PanelLeft size={17}/></IconButton>
          <IconButton action={()=>setMobile(false)} label={t("close")} extra="st-mobile"><X size={18}/></IconButton>
        </div>
        <button className="st-primary st-new" disabled={mode.readOnly} onClick={newChat} aria-label={t(mode.readOnly?"reader":"new")}><Plus size={19}/><span>{t(mode.readOnly?"reader":"new")}</span></button>
        <div className="st-side-scroll">
          <div className="st-section">{t("library")}</div>
          {nav.map(([id,Icon])=><button key={id} title={t(id)} className="st-nav" aria-current={!group&&view===id?"page":undefined} onClick={()=>go(id)}>
            <Icon size={17.5}/><span>{t(id)}</span>{id==="inbox"&&count!==null&&<em>{count}</em>}</button>)}
          <div className="st-section"><span>{t("spaces")}</span><IconButton label={t("newSpace")} action={()=>edit()}><Plus size={16}/></IconButton></div>
          {spaces.map(s=><button key={s.name} className="st-nav" title={s.label} aria-current={group===s.name?"page":undefined} onClick={()=>go("inbox",s.name)}>
            <i className="st-dot" style={{background:colors[s.color]}}/><span>{s.label}</span>
          </button>)}
          {!spaces.length&&<button className="st-nav st-faint" onClick={()=>edit()}><Plus size={17}/><span>{t("newSpace")}</span></button>}
          <div className="st-section">{t("manage")}</div>
          <button title={t("network")} className="st-nav" aria-current={view==="network"?"page":undefined} onClick={()=>go("network")}><Network size={18}/><span>{t("network")}</span></button>
          <button title={t("agents")} className="st-nav" aria-current={view==="agents"?"page":undefined} onClick={()=>go("agents")}><Blocks size={18}/><span>{t("agents")}</span></button>
          <a className="st-nav" href="/" title={t("inspector")} onClick={event=>{
            if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||event.button!==0)return;
            event.preventDefault();setMobile(false);returnTo.current=window.location.pathname+window.location.hash;
            window.history.pushState({studioInspector:true},"","/");setInspecting(true);
          }}><HardDrive size={17}/><span>{t("inspector")}</span><ArrowUpRight className="st-ext" size={13}/></a>
        </div>
        <div className="st-side-footer">
          <button className="st-connection" onClick={connect} title={t("connect")}><i data-on={!!token||sample}/><span>{t(sample?"example":token?"connected":mode.manager?"connect":"local")}</span><ChevronDown size={14}/></button>
          <button className="st-nav st-migration" disabled={mode.readOnly} title={t(mode.readOnly?"reader":"migration")} aria-label={t("migration")} onClick={()=>{setMobile(false);setModal({type:"migration"});}}><ArrowLeftRight size={16}/><span>{t("migration")}</span></button>
          <div className="st-between"><label className="st-language" title={t("language")}><Globe2 size={16}/><select aria-label={t("language")} value={lang} onChange={e=>{setLang(e.target.value as Language);set("language",e.target.value);}}>
            {languages.map(([code,name])=><option value={code} key={code}>{name}</option>)}</select></label>
            <IconButton label={t(dark?"light":"dark")} action={()=>{setDark(!dark);set("appearance",dark?"light":"dark");}}>{dark?<Sun size={18}/>:<Moon size={18}/>}</IconButton>
          </div>
        </div>
        <button className="st-expand" aria-label={t("menu")} onClick={toggle}><PanelLeft size={17}/></button>
      </aside>
      <div className="st-main" inert={mobile}>
        <div className="st-mobile-bar"><IconButton label={t("menu")} action={()=>setMobile(true)}><Menu size={20}/></IconButton>
          <b>{selected?.label??t(view)}</b><IconButton disabled={mode.readOnly} label={t(mode.readOnly?"reader":"new")} action={newChat}><Plus size={20}/></IconButton>
        </div>
        {view==="network"?<NetworkView/>:view==="agents"?<Catalog/>:
        <Conversations origin={origin} consumed={()=>setOrigin(null)} key={session} drafts={notes.current} scope={location} stores={stores} start={pending} launch={setPending} onCount={setCount} openStore={name=>setOpened(old=>old.includes(name)?old:[...old,name])}/>}
      </div>
      {modal?.type==="edit"&&<SpaceForm space={modal.space} close={close}/>}
      {modal?.type==="connect"&&<ConnectDialog close={close} forget={forget} connected={connected}/>}
      {modal?.type==="migration"&&<MigrationDialog close={close}/>}
      {modal?.type==="access"&&<AccessDialog space={modal.space} close={close}/>}
      {modal?.type==="setup"&&<SetupDialog id={modal.agent} initial={modal.space} close={close}/>}
      {notice&&<div role={notice.problem?"alert":"status"} className="st-toast">{!notice.problem&&<Check size={16}/>}{notice.text}</div>}
    </div>
    {inspecting&&<Inspector onStudio={()=>window.history.back()}/>}
  </StudioContext.Provider>;
}
