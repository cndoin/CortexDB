"use client";
import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {Archive,ArrowLeft,ArrowUp,Bookmark,Check,CheckCheck,ChevronDown,Copy,Download,Ellipsis,FileUp,
  History,Link2,MessageCircle,PanelLeftClose,PanelLeftOpen,Pencil,Pin,PinOff,Plus,RefreshCw,Search,Share2,
  SquareCheck,Trash2,Pause,Play,FilePenLine,X} from "lucide-react";
import {correctionCandidate,maxText,newId,type Message,type ThreadState} from "./model";
import {members,post,colors} from "./spaces";
import {useStudio} from "./state";
import {Avatar,Dialog,IconButton,Stack,nameOf} from "./ui";
import {relativeDate,type Selection} from "./threads";
import {CopyReviewDialog,RepairDialog,RevisionDialog,VisibilityDialog,ExportDialog,type RecordAction} from "./message-actions";
import type {Launch} from "./transcript";
import type {Drafts} from "./drafts";

type Response={messages:Message[];more:boolean};
type Action="rename"|"moveTrash"|"moveArchive"|"instructions";
type Props={thread:Selection;jump?:{node:string};find:(saved?:boolean)=>void;refresh:()=>void;back:()=>void;single:boolean;toggle:()=>void;forward:(data:Launch)=>void;upload:()=>void;drafts:Drafts};
function rich(text:string):ReactNode {
  // Render text, emphasis and code as React nodes, never raw HTML.
  return text.split(/(```[\s\S]*?```)/g).map((block,i)=>block.startsWith("```")?
    <pre key={i}>{block.slice(3,-3).replace(/^\w*\n/,"")}</pre>:
    <span key={i}>{block.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part,j)=>part.startsWith("**")&&part.endsWith("**")?
      <strong key={j}>{part.slice(2,-2)}</strong>:part.startsWith("`")&&part.endsWith("`")&&part.length>1?<code key={j}>{part.slice(1,-1)}</code>:part)}</span>);
}
export function ThreadPane({thread,jump,find,refresh,back,single,toggle,forward,upload,drafts}:Props){
  const {t,lang,token,spaces,stores,notify,copy,go,focusSpace,error,baseGroup,readOnly}=useStudio();
  const {group,id}=thread;
  const space=spaces.find(g=>g.name===group);
  const ref=useRef<HTMLDivElement>(null);
  const editor=useRef<HTMLTextAreaElement>(null);
  const [list,setList]=useState<Message[]>([]);
  const [limit,setLimit]=useState(80);
  const [anchors,setAnchors]=useState<string[]>([]);
  const before=anchors.at(-1);
  const [spot,setSpot]=useState(jump?.node);
  const around=before?undefined:spot;
  function movePage(next:string[]){
    bottom.current=true;oldHeight.current=0;previous.current="";
    setList([]);setLoaded(false);setMore(false);setNewest(false);
    setAnchors(next);setLimit(250);
  }
  const [more,setMore]=useState(false);
  const [failed,setFailed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [loaded,setLoaded]=useState(false);
  const [menu,setMenu]=useState(false);
  const scrollTo=useRef<string|undefined>(jump?.node);
  const [selection,setSelection]=useState<Message[]|null>(null);
  const [action,setAction]=useState<RecordAction|null>(null);
  const [privacy,setPrivacy]=useState<"erase"|"pause"|null>(null);
  const [comparison,setComparison]=useState<{message:Message;library:string}|null>(null);
  const [repairing,setRepairing]=useState(false);
  const [downloading,setDownloading]=useState(false);
  const [keep,setKeep]=useState(false);
  const key=group+":"+id;
  const [modal,setModal]=useState<Action|null>(null);
  const [label,setLabel]=useState(thread.title||t("feed"));
  const [text,setText]=useState(drafts.get(group+":"+id)??"");
  const [revision,setRevision]=useState(0);
  const [request,setRequest]=useState(newId);
  const [newest,setNewest]=useState(false);
  const bottom=useRef(true);
  const previous=useRef("");
  const oldHeight=useRef(0);
  const details=useRef<HTMLDivElement>(null);
  const input=(value:string)=>{
    const remembered=drafts.remembered(key);
    setText(value);drafts.set(key,value);
    if(remembered&&!drafts.remembered(key))notify(t("saveFailed"));
  };
  function update(){setRevision(n=>n+1);refresh();}
  useEffect(()=>{
    if(!jump)return;
    scrollTo.current=jump.node;bottom.current=false;previous.current="";
    setSpot(jump.node);setAnchors([]);setLimit(80);setNewest(false);setRevision(n=>n+1);
  },[jump]);
  useEffect(()=>{
    let stopped=false;
    const ctl=new AbortController();
    async function read(){
      try{
        if(document.hidden||window.location.pathname==="/")return;
        const data=await post<Response>("studio",{action:"read",group,id,limit,before,around},token,ctl.signal);
        if(stopped)return;
        const fingerprint=JSON.stringify(data.messages);
        if(previous.current!==fingerprint){
          if(!before&&!around&&!bottom.current&&!oldHeight.current)setNewest(true);
          previous.current=fingerprint;setList(data.messages);
        }
        setMore(data.more);setFailed(false);setLoaded(true);
      }catch{if(!stopped)setFailed(true);}

    }
    void read();
    const resume=()=>{if(!document.hidden)void read();};
    window.addEventListener("studio-resume",resume);
    document.addEventListener("visibilitychange",resume);
    return()=>{stopped=true;ctl.abort();window.removeEventListener("studio-resume",resume);document.removeEventListener("visibilitychange",resume);};
  },[id,group,token,revision,limit,before,around,thread.at,thread.count,thread.stamp]);
  useLayoutEffect(()=>{
    const el=ref.current;if(!el)return;
    const observer=new ResizeObserver(()=>{if(bottom.current&&el.clientHeight>0)el.scrollTop=el.scrollHeight;});
    observer.observe(el);
    return()=>observer.disconnect();
  },[]);
  useLayoutEffect(()=>{
    const el=ref.current;if(!el)return;
    if(around&&scrollTo.current===around){
      const target=Array.from(el.querySelectorAll<HTMLElement>(".st-message")).find(m=>m.dataset.node===around);
      if(target){bottom.current=false;target.scrollIntoView({block:"center"});scrollTo.current=undefined;}
      return;
    }
    if(oldHeight.current){el.scrollTop+=el.scrollHeight-oldHeight.current;oldHeight.current=0;}
    else if(bottom.current)el.scrollTop=el.scrollHeight;
  },[list,around]);
  useEffect(()=>{
    if(!menu)return;
    const click=(e:PointerEvent)=>{if(!details.current?.contains(e.target as Node))setMenu(false);};
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape")setMenu(false);};
    document.addEventListener("pointerdown",click);document.addEventListener("keydown",key);
    return()=>{document.removeEventListener("pointerdown",click);document.removeEventListener("keydown",key);};
  },[menu]);
  async function edit(change:{pinned?:boolean;state?:ThreadState;title?:string}){
    if(readOnly||busy)return;
    setBusy(true);setMenu(false);
    try{
      await post("studio",{action:"edit",group,id,version:thread.version,...change},token);
      setModal(null);refresh();notify(t("synced"));if(change.state)back();
    }catch(e){error(e);refresh();setModal(null);}
    finally{setBusy(false);}
  }
  async function checkCopy(message:Message){
    const origin=message.origin;
    setBusy(true);
    try{
      for(const library of ["",...stores]){
        if(library===group)continue;
        const info=await post<{status:string}>("studio",{action:"checkCopy",group:library,origin},token);
        if(info.status==="current"){notify(t("copyCurrent"));return;}
        if(info.status==="changed"){setComparison({message,library});return;}
      }
      notify(t("copyUnknown"));
    }catch(e){error(e);}finally{setBusy(false);}
  }
  async function mark(message:Message){
    if(readOnly||busy)return;setBusy(true);
    try{await post("studio",{action:"save",group,id,node:message.id,saved:!message.saved},token);update();}
    catch(e){error(e);}finally{setBusy(false);}
  }
  async function send(forceAppend=false){
    if(readOnly||busy||!text.trim()||thread.pendingImport)return;
    const item=!forceAppend&&correctionCandidate(text,list);
    if(item){setAction({kind:"correct",item,suggestion:text.trim()});return;}
    setBusy(true);
    try{
      await post("studio",{action:"append",group,id,request,lines:[{author:"me",text:text.trim()}]},token);
      input("");setRequest(newId());bottom.current=true;update();
    }catch(e){error(e);}
    finally{setBusy(false);requestAnimationFrame(()=>editor.current?.focus());}
  }
  function exportFile(){setMenu(false);setDownloading(true);}
  const agents=space?members(space):thread.authors.filter(a=>a!=="me");
  const visible=list;
  const selected=[...selection??[]].sort((a,b)=>(a.sequence??0)-(b.sequence??0));
  const picked=(id:string)=>selection?.some(m=>m.id===id);
  const switchPick=(id:string)=>setSelection(old=>{
    if(old?.some(m=>m.id===id))return old.filter(m=>m.id!==id);
    const item=list.find(m=>m.id===id);
    return item?[...old??[],item]:old;
  });
  function show(action:Action){setMenu(false);setLabel(thread.title||t("feed"));setModal(action);}
  const server=group||baseGroup?"cortexdb-group-"+(group||baseGroup):"cortexdb";
  const instruction=t("directive")+"\n"+server+"\n"+JSON.stringify({session_id:id},null,2);
  return <div className="st-detail" data-testid="studio-thread">
    <div className="st-chat-head">
      <IconButton label={t("back")} action={back} extra="st-return"><ArrowLeft size={19}/></IconButton>
      <IconButton label={t("menu")} action={toggle} extra="st-list-toggle">{single?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</IconButton>
      <div className="st-head-name"><h2 title={thread.title||t("feed")}>{thread.title||t("feed")}</h2>
        <button disabled={!space} onClick={()=>{focusSpace(group);go("network");}}><i style={{background:space?colors[space.color]:"#94a2b8"}}/>{space?.label??(baseGroup?"#"+baseGroup:t("private"))}<span>·</span>{thread.count} {t("notes")}</button>
      </div>
      <div className="st-head-actions">
        {agents.length>0&&<button className="st-participants" title={t("people")} onClick={()=>{if(group)focusSpace(group);go("network");}}><Stack ids={agents} size={28}/></button>}
        <IconButton action={()=>find()} label={t("search")}><Search size={18}/></IconButton>
        {!readOnly&&!thread.pendingImport&&<IconButton action={()=>setSelection(selection?null:[])} label={t("select")} active={!!selection}><Share2 size={17}/></IconButton>}
        <div className="st-pop-wrap" ref={details}>
          <IconButton action={()=>setMenu(!menu)} label={t("more")} active={menu}><Ellipsis size={20}/></IconButton>
          {menu&&<div className="st-pop">
            {!readOnly&&!thread.pendingImport&&<button disabled={busy} onClick={()=>show("rename")}><Pencil/>{t("rename")}</button>}
            {!readOnly&&<button disabled={busy} onClick={()=>edit({pinned:!thread.pinned})}>{thread.pinned?<PinOff/>:<Pin/>}{t(thread.pinned?"unpin":"pin")}</button>}
            <button onClick={()=>{setMenu(false);find(true);}}><Bookmark/>{t("starred")}</button>
            {!readOnly&&<button disabled={busy} onClick={()=>show("instructions")}><Link2/>{t("instructions")}</button>}
            {!readOnly&&<button disabled={busy} onClick={()=>{setMenu(false);setKeep(true);}}><History/>{t("tabDraft")}{drafts.remembered(key)&&<Check/>}</button>}
            <button disabled={busy||!thread.count} onClick={exportFile}><Download/>{t("export")}</button>
            <button onClick={()=>{setMenu(false);update();}}><RefreshCw/>{t("refresh")}</button>
            {!readOnly&&<><hr/>
            {!id&&<button disabled={busy} onClick={()=>{setMenu(false);setRepairing(true);}}><History/>{t("repairTitle")}</button>}
            {id&&!thread.pendingImport&&<button disabled={busy} onClick={()=>{setMenu(false);setPrivacy("pause");}}>{thread.paused?<Play/>:<Pause/>}{t(thread.paused?"resumeAgent":"pauseAgent")}</button>}
            {thread.state!=="inbox"?<button disabled={busy} onClick={()=>edit({state:"inbox"})}><History/>{t("restore")}</button>:
              <button onClick={()=>show("moveArchive")}><Archive/>{t("moveArchive")}</button>}
            {thread.state!=="trash"&&<button className="st-danger" disabled={busy} onClick={()=>show("moveTrash")}><Trash2/>{t("moveTrash")}</button>}
            {id&&thread.state==="trash"&&<button className="st-danger" disabled={busy} onClick={()=>{setMenu(false);setPrivacy("erase");}}><Trash2/>{t("deleteForever")}</button>}</>}
          </div>}
        </div>
      </div>
    </div>
    {thread.paused&&<div className="st-pause-notice"><Pause size={14}/><span>{t(thread.pendingImport?.forwarded?"partialCopy":thread.pendingImport?"incomplete":"paused")}</span>
      {!readOnly&&!thread.pendingImport&&<button className="st-link" onClick={()=>setPrivacy("pause")}>{t("resumeAgent")}</button>}</div>}
    {around&&<div className="st-pause-notice"><Search size={14}/>{t("currentHit")}
      <button className="st-link" onClick={()=>{setSpot(undefined);movePage([]);}}>{t("latest")} <X size={14}/></button></div>}
    <div className="st-messages" ref={ref} onScroll={e=>{
      const el=e.currentTarget;bottom.current=el.scrollHeight-el.scrollTop-el.clientHeight<56;
      if(bottom.current)setNewest(false);
    }}>
      <div className="st-feed">
        {more&&list.length>0&&<button className="st-load st-link" onClick={()=>{
          if(around||limit>=250)movePage([...anchors,list[0].id]);
          else{oldHeight.current=ref.current?.scrollHeight??0;setLimit(250);}
        }}>{t(limit>=250?"earlier":"load")}</button>}
        {failed&&<button role="alert" className="st-load st-danger" onClick={update}>{t("retry")}</button>}
        {!visible.length&&loaded&&<div className="st-blank"><MessageCircle size={32}/><h2>{list.length?t("noMatch"):t("first")}</h2></div>}
        {visible.map((message,i)=>{
          const own=message.author==="me",date=new Date(message.at);
          const separator=i===0||date.toDateString()!==new Date(visible[i-1].at).toDateString();
          return <div key={message.id}>
            {separator&&<div className="st-date"><span>{relativeDate(message.at,lang,t("today"),t("yesterday"))}</span></div>}
            <div className="st-message" data-own={own} data-located={around===message.id} data-node={message.id} data-picked={!!picked(message.id)}>
              {selection&&<input type="checkbox" aria-label={t("select")+" "+(i+1)} checked={!!picked(message.id)} onChange={()=>switchPick(message.id)}/>}
              {!own&&<Avatar id={message.author} size={33}/>}
              <div className="st-content">
                <div className="st-by"><b>{nameOf(message.author,t)}</b><time>{date.toLocaleTimeString(lang,{hour:"2-digit",minute:"2-digit"})}</time>
                  {message.previous&&<button className="st-revised" onClick={()=>setAction({kind:"history",item:message})} title={t("versions")}>
                    <History size={12}/>{t("revised")}{message.originalAuthor&&message.originalAuthor!==message.author&&" · "+t("originalSpeaker")+" "+nameOf(message.originalAuthor,t)}
                  </button>}
                  {message.until&&<span>{t("validUntil")} {new Date(message.until).toLocaleString(lang)}</span>}
                  {message.copiedAt&&message.origin&&<button disabled={busy} className="st-revised" title={new Date(message.copiedAt).toLocaleString(lang)}
                    onClick={()=>checkCopy(message)}>{t("markedCopy")} · {t("checkCopy")}</button>}
                  {message.saved&&<Bookmark size={13} fill="currentColor"/>}
                </div>
                <div className="st-bubble" onClick={selection?()=>switchPick(message.id):undefined}>{rich(message.text)}</div>
                <div className="st-bubble-actions">
                  <IconButton label={t("copy")} action={()=>copy(message.text)}><Copy size={14}/></IconButton>
                  {!readOnly&&!thread.pendingImport&&!message.until&&<IconButton disabled={busy} label={t("correct")} action={()=>setAction({kind:"correct",item:message})}><FilePenLine size={14}/></IconButton>}
                  {!readOnly&&!thread.pendingImport&&<IconButton disabled={busy} label={t(message.saved?"unstar":"star")} active={message.saved} action={()=>mark(message)}><Bookmark size={14}/></IconButton>}
                  {!readOnly&&!thread.pendingImport&&<IconButton label={t("select")+" "+(i+1)} action={()=>switchPick(message.id)}><SquareCheck size={14}/></IconButton>}
                </div>
              </div>
            </div>
          </div>;
        })}
      </div>
    </div>
    {newest&&<button className="st-newer st-soft" onClick={()=>{if(ref.current)ref.current.scrollTop=ref.current.scrollHeight;setNewest(false);}}><ChevronDown size={16}/>{t("latest")}</button>}
    <div className="st-composer-area">
      {selection?<div className="st-selection"><button className="st-link" onClick={()=>setSelection(null)}>{t("cancel")}</button>
        <span>{t("chosen")} · {selected.length}</span>
        <button className="st-soft" disabled={!selected.length} onClick={exportFile}><Download size={15}/>{t("export")}</button>
        {!baseGroup&&<button className="st-primary" disabled={!selected.length||(!group&&!spaces.length)}
          onClick={()=>forward({kind:"forward",group,title:t("chosen"),lines:selected.map(({author,text})=>({author,text})),source:{id,nodes:selected.map(m=>({node:m.id,revision:m.revision}))}})}><Share2 size={15}/>{t("forward")}</button>}</div>:
        before||around?<div className="st-selection">
          <button className="st-link" onClick={()=>{setSpot(undefined);movePage([]);}}>{t("latest")}</button>
          {before&&<><span>{anchors.length+1}</span>
          <button className="st-soft" onClick={()=>{if(anchors.length===1)scrollTo.current=spot;movePage(anchors.slice(0,-1));}}>{t("newer")}<ChevronDown size={15}/></button></>}
        </div>:readOnly?<p className="st-load st-tip">{t("reader")}</p>:thread.state!=="inbox"?<button className="st-soft st-load" onClick={()=>edit({state:"inbox"})}><History size={16}/>{t("restore")}</button>:
        thread.pendingImport?.forwarded?<span className="st-tip">{t("batch")} · {thread.pendingImport.next} / {thread.pendingImport.parts}</span>:
        thread.pendingImport?<button className="st-soft st-load" onClick={()=>forward({kind:"import",group,title:thread.title,resume:{id,...thread.pendingImport!}})}><FileUp size={16}/>{t("resumeImport")} · {thread.pendingImport.next} / {thread.pendingImport.parts}</button>:
        <div className="st-composer">
          <textarea ref={editor} rows={1} maxLength={maxText} value={text} aria-label={t("message")} placeholder={t("message")} readOnly={busy}
            onChange={e=>{input(e.target.value);setRequest(newId());}}
            onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send();}}}/>
          <div className="st-between">
            <div className="st-inline"><IconButton label={t("import")} action={upload}><Plus size={19}/></IconButton>
              <button className="st-hand" onClick={()=>show("instructions")} title={t("instructions")}><Link2 size={15}/>{t("toSpace")} · {space?.label??(baseGroup?"#"+baseGroup:t("private"))}</button></div>
            <div className="st-inline"><small>{text.length>500?text.length+" / "+maxText:t(text&&drafts.remembered(key)?"draftSession":"note")}</small>
              <button className="st-send" aria-label={t("send")} disabled={!text.trim()||busy} onClick={()=>void send()}><ArrowUp size={20} strokeWidth={2.5}/></button></div>
          </div>
        </div>}
    </div>
    {comparison&&<CopyReviewDialog {...comparison} thread={thread} close={()=>setComparison(null)} done={()=>{
      setComparison(null);setSelection(null);update();notify(t("synced"));
    }}/>}
    {action&&<RevisionDialog thread={thread} data={action} close={()=>setAction(null)} append={()=>send(true)} done={()=>{
      if(action.suggestion!==undefined){input("");setRequest(newId());}
      setAction(null);setSelection(null);update();notify(t("synced"));
    }}/>}
    {privacy&&<VisibilityDialog thread={thread} erase={privacy==="erase"} close={()=>setPrivacy(null)} done={erased=>{
      setPrivacy(null);if(erased){input("");back();}update();notify(t("synced"));
    }}/>}
    {keep&&<Dialog title={t("tabDraft")} close={()=>setKeep(false)} t={t}><div className="st-form">
      <p className="st-tip">{t("draftHint")}</p>
      <div className="st-controls"><button className="st-soft" onClick={()=>setKeep(false)}>{t("cancel")}</button>
        <button className="st-primary" onClick={()=>{
          if(!drafts.remember(key,!drafts.remembered(key)))notify(t("saveFailed"));
          setKeep(false);
        }}>{t(drafts.remembered(key)?"off":"tabDraft")}</button></div></div></Dialog>}
    {repairing&&<RepairDialog thread={thread} close={()=>setRepairing(false)} done={()=>{setRepairing(false);update();notify(t("synced"));}}/>}
    {downloading&&<ExportDialog thread={thread} selection={selected} close={()=>setDownloading(false)}/>}
    {modal&&<Dialog title={t(modal)} t={t} close={()=>setModal(null)} busy={busy}>
      <form className="st-form" onSubmit={e=>{e.preventDefault();if(modal!=="instructions")void edit(modal==="rename"?{title:label.trim()}:{state:modal==="moveTrash"?"trash":"archive"});}}>
        {modal==="instructions"?<><p>{t("sessionHint")}</p><pre className="st-code">{instruction}</pre><button type="button" className="st-primary" onClick={()=>{copy(instruction);setModal(null);}}><Copy size={15}/>{t("copy")}</button></>:
        <>{modal==="rename"?<label>{t("title")}<input required autoFocus value={label} maxLength={120} onChange={e=>setLabel(e.target.value)}/></label>:<p>{thread.title} · {t(thread.paused?"paused":"organize")}</p>}
          <div className="st-controls"><button type="button" className="st-soft" onClick={()=>setModal(null)}>{t("cancel")}</button>
            <button className="st-primary" disabled={busy||!label.trim()}>{t(modal==="rename"?"save":modal)}</button></div></>}
      </form>
    </Dialog>}
  </div>;
}
