"use client";
import {useEffect,useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {Archive,ArrowLeft,ArrowUp,Bookmark,Check,CheckCheck,ChevronDown,Copy,Download,Ellipsis,FileUp,
  History,Link2,MessageCircle,PanelLeftClose,PanelLeftOpen,Pencil,Pin,PinOff,Plus,RefreshCw,Search,Share2,
  SquareCheck,Trash2,X} from "lucide-react";
import {maxLines,maxText,newId,type Message,type ThreadState} from "./model";
import {members,post,colors} from "./spaces";
import {useStudio} from "./state";
import {Avatar,Dialog,IconButton,Stack,download,nameOf} from "./ui";
import {relativeDate,type Selection} from "./threads";
import type {Launch} from "./transcript";

type Response={messages:Message[];more:boolean};
type Action="rename"|"moveTrash"|"moveArchive"|"instructions";
type Props={thread:Selection;refresh:()=>void;back:()=>void;single:boolean;toggle:()=>void;forward:(data:Launch)=>void;upload:()=>void;drafts:Map<string,string>};
function rich(text:string):ReactNode {
  // Render text, emphasis and code as React nodes, never raw HTML.
  return text.split(/(```[\s\S]*?```)/g).map((block,i)=>block.startsWith("```")?
    <pre key={i}>{block.slice(3,-3).replace(/^\w*\n/,"")}</pre>:
    <span key={i}>{block.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part,j)=>part.startsWith("**")&&part.endsWith("**")?
      <strong key={j}>{part.slice(2,-2)}</strong>:part.startsWith("`")&&part.endsWith("`")&&part.length>1?<code key={j}>{part.slice(1,-1)}</code>:part)}</span>);
}
export function ThreadPane({thread,refresh,back,single,toggle,forward,upload,drafts}:Props){
  const {t,lang,token,spaces,notify,copy,go,focusSpace,error,baseGroup,readOnly}=useStudio();
  const {group,id}=thread;
  const space=spaces.find(g=>g.name===group);
  const ref=useRef<HTMLDivElement>(null);
  const editor=useRef<HTMLTextAreaElement>(null);
  const [list,setList]=useState<Message[]>([]);
  const [limit,setLimit]=useState(80);
  const [anchors,setAnchors]=useState<string[]>([]);
  const before=anchors.at(-1);
  function movePage(next:string[]){
    bottom.current=true;oldHeight.current=0;previous.current="";
    setList([]);setLoaded(false);setMore(false);setSelection(null);setNewest(false);
    setAnchors(next);setLimit(250);
  }
  const [more,setMore]=useState(false);
  const [failed,setFailed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [loaded,setLoaded]=useState(false);
  const [menu,setMenu]=useState(false);
  const [search,setSearch]=useState(false);
  const [q,setQ]=useState("");
  const [stars,setStars]=useState(false);
  const [selection,setSelection]=useState<string[]|null>(null);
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
  const input=(value:string)=>{setText(value);drafts.set(group+":"+id,value);};
  function update(){setRevision(n=>n+1);refresh();}
  useEffect(()=>{
    let stopped=false,timer:ReturnType<typeof setTimeout>|undefined;
    const ctl=new AbortController();
    async function read(){
      try{
        if(document.hidden)return;
        const data=await post<Response>("studio",{action:"read",group,id,limit,before},token,ctl.signal);
        if(stopped)return;
        const fingerprint=JSON.stringify(data.messages);
        if(previous.current!==fingerprint){
          if(!before&&!bottom.current&&!oldHeight.current)setNewest(true);
          previous.current=fingerprint;setList(data.messages);
        }
        setMore(data.more);setFailed(false);setLoaded(true);
      }catch{if(!stopped)setFailed(true);}
      finally{if(!stopped)timer=setTimeout(read,6500);}
    }
    void read();
    return()=>{stopped=true;clearTimeout(timer);ctl.abort();};
  },[id,group,token,revision,limit,before,thread.at,thread.count]);
  useLayoutEffect(()=>{
    const el=ref.current;if(!el)return;
    const observer=new ResizeObserver(()=>{if(bottom.current&&el.clientHeight>0)el.scrollTop=el.scrollHeight;});
    observer.observe(el);
    return()=>observer.disconnect();
  },[]);
  useLayoutEffect(()=>{
    const el=ref.current;if(!el)return;
    if(oldHeight.current){el.scrollTop+=el.scrollHeight-oldHeight.current;oldHeight.current=0;}
    else if(bottom.current)el.scrollTop=el.scrollHeight;
  },[list,stars,q]);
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
  async function mark(message:Message){
    if(readOnly||busy)return;setBusy(true);
    try{await post("studio",{action:"save",group,id,node:message.id,saved:!message.saved},token);update();}
    catch(e){error(e);}finally{setBusy(false);}
  }
  async function send(){
    if(readOnly||busy||!text.trim())return;
    setBusy(true);
    try{
      await post("studio",{action:"append",group,id,request,lines:[{author:"me",text:text.trim()}]},token);
      input("");setRequest(newId());setStars(false);setQ("");bottom.current=true;update();
    }catch(e){error(e);}
    finally{setBusy(false);requestAnimationFrame(()=>editor.current?.focus());}
  }
  async function exportFile(){
    setMenu(false);setBusy(true);
    try{
      const rows:Message[]=[];let before:string|undefined;
      do{
        const data:Response=await post("studio",{action:"read",group,id,limit:250,before},token);
        rows.unshift(...data.messages);before=data.more?data.messages[0]?.id:undefined;
        if(rows.length>50000)throw Error("size");
      }while(before);
      download("cortexdb-"+new Date().toISOString().slice(0,10)+".json",JSON.stringify({
        title:thread.title,messages:rows.map(m=>({role:m.author==="me"?"user":"assistant",author:m.author,content:m.text,at:m.at}))
      },null,2));
    }catch(e){error(e);}finally{setBusy(false);}
  }
  const agents=space?members(space):thread.authors.filter(a=>a!=="me");
  const visible=list.filter(m=>(!stars||m.saved)&&(!q||m.text.toLocaleLowerCase().includes(q.toLocaleLowerCase())));
  const selected=list.filter(m=>selection?.includes(m.id));
  const switchPick=(id:string)=>setSelection(old=>old?.includes(id)?old.filter(key=>key!==id):[...old??[],id]);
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
        <IconButton action={()=>{setSearch(!search);setQ("");}} label={t("search")} active={search}><Search size={18}/></IconButton>
        {!baseGroup&&!readOnly&&<IconButton action={()=>setSelection(selection?null:[])} label={t("select")} active={!!selection}><Share2 size={17}/></IconButton>}
        <div className="st-pop-wrap" ref={details}>
          <IconButton action={()=>setMenu(!menu)} label={t("more")} active={menu}><Ellipsis size={20}/></IconButton>
          {menu&&<div className="st-pop">
            {!readOnly&&<button disabled={busy} onClick={()=>show("rename")}><Pencil/>{t("rename")}</button>}
            {!readOnly&&<button disabled={busy} onClick={()=>edit({pinned:!thread.pinned})}>{thread.pinned?<PinOff/>:<Pin/>}{t(thread.pinned?"unpin":"pin")}</button>}
            <button onClick={()=>{setStars(!stars);setMenu(false);}}><Bookmark/>{t("starred")}{stars&&<Check/>}</button>
            {!readOnly&&<button disabled={busy} onClick={()=>show("instructions")}><Link2/>{t("instructions")}</button>}
            <button disabled={busy} onClick={exportFile}><Download/>{t("export")}</button>
            <button onClick={()=>{setMenu(false);update();}}><RefreshCw/>{t("refresh")}</button>
            {!readOnly&&<><hr/>
            {thread.state!=="inbox"?<button disabled={busy} onClick={()=>edit({state:"inbox"})}><History/>{t("restore")}</button>:
              <button onClick={()=>show("moveArchive")}><Archive/>{t("moveArchive")}</button>}
            {thread.state!=="trash"&&<button className="st-danger" disabled={busy} onClick={()=>show("moveTrash")}><Trash2/>{t("moveTrash")}</button>}</>}
          </div>}
        </div>
      </div>
    </div>
    {search&&<div className="st-search st-inner-search"><Search size={15}/><input autoFocus aria-label={t("search")} value={q} onChange={e=>setQ(e.target.value)}/><span>{visible.length}</span>
      <button onClick={()=>{setSearch(false);setQ("");}} aria-label={t("close")}><X size={16}/></button></div>}
    {stars&&<button className="st-link st-load" onClick={()=>setStars(false)}><Bookmark size={14}/>{t("starred")}<X size={14}/></button>}
    <div className="st-messages" ref={ref} onScroll={e=>{
      const el=e.currentTarget;bottom.current=el.scrollHeight-el.scrollTop-el.clientHeight<56;
      if(bottom.current)setNewest(false);
    }}>
      <div className="st-feed">
        {more&&list.length>0&&<button className="st-load st-link" onClick={()=>{
          if(limit>=250)movePage([...anchors,list[0].id]);
          else{oldHeight.current=ref.current?.scrollHeight??0;setLimit(250);}
        }}>{t(limit>=250?"earlier":"load")}</button>}
        {failed&&<button role="alert" className="st-load st-danger" onClick={update}>{t("retry")}</button>}
        {!visible.length&&loaded&&<div className="st-blank"><MessageCircle size={32}/><h2>{list.length?t("noMatch"):t("first")}</h2></div>}
        {visible.map((message,i)=>{
          const own=message.author==="me",date=new Date(message.at);
          const separator=i===0||date.toDateString()!==new Date(visible[i-1].at).toDateString();
          return <div key={message.id}>
            {separator&&<div className="st-date"><span>{relativeDate(message.at,lang,t("today"),t("yesterday"))}</span></div>}
            <div className="st-message" data-own={own} data-picked={!!selection?.includes(message.id)}>
              {selection&&<input type="checkbox" aria-label={t("select")+" "+(i+1)} checked={selection.includes(message.id)} onChange={()=>switchPick(message.id)}/>}
              {!own&&<Avatar id={message.author} size={33}/>}
              <div className="st-content">
                <div className="st-by"><b>{nameOf(message.author,t)}</b><time>{date.toLocaleTimeString(lang,{hour:"2-digit",minute:"2-digit"})}</time>
                  {message.saved&&<Bookmark size={13} fill="currentColor"/>}
                </div>
                <div className="st-bubble" onClick={selection?()=>switchPick(message.id):undefined}>{rich(message.text)}</div>
                <div className="st-bubble-actions">
                  <IconButton label={t("copy")} action={()=>copy(message.text)}><Copy size={14}/></IconButton>
                  {!readOnly&&<IconButton disabled={busy} label={t(message.saved?"unstar":"star")} active={message.saved} action={()=>mark(message)}><Bookmark size={14}/></IconButton>}
                  {!baseGroup&&!readOnly&&<IconButton label={t("select")+" "+(i+1)} action={()=>switchPick(message.id)}><SquareCheck size={14}/></IconButton>}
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
        <span>{t("chosen")} · {selected.length}</span><button className="st-primary" disabled={!selected.length||selected.length>maxLines||!!baseGroup||(!group&&!spaces.length)}
          onClick={()=>forward({kind:"forward",group,title:(thread.title||t("feed")).replace(/[\u0000-\u001f]/g," ").slice(0,120),lines:selected.map(({author,text})=>({author,text}))})}><Share2 size={15}/>{t("forward")}</button></div>:
        before?<div className="st-selection">
          <button className="st-link" onClick={()=>movePage([])}>{t("latest")}</button>
          <span>{anchors.length+1}</span>
          <button className="st-soft" onClick={()=>movePage(anchors.slice(0,-1))}>{t("newer")}<ChevronDown size={15}/></button>
        </div>:readOnly?<p className="st-load st-tip">{t("reader")}</p>:thread.state!=="inbox"?<button className="st-soft st-load" onClick={()=>edit({state:"inbox"})}><History size={16}/>{t("restore")}</button>:
        <div className="st-composer">
          <textarea ref={editor} rows={1} maxLength={maxText} value={text} aria-label={t("message")} placeholder={t("message")} readOnly={busy}
            onChange={e=>{input(e.target.value);setRequest(newId());}}
            onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing&&e.keyCode!==229){e.preventDefault();void send();}}}/>
          <div className="st-between">
            <div className="st-inline"><IconButton label={t("import")} action={upload}><Plus size={19}/></IconButton>
              <button className="st-hand" onClick={()=>show("instructions")}><Link2 size={15}/>{t("instructions")}</button></div>
            <div className="st-inline"><small>{text.length>500?text.length+" / "+maxText:t("note")}</small>
              <button className="st-send" aria-label={t("send")} disabled={!text.trim()||busy} onClick={send}><ArrowUp size={20} strokeWidth={2.5}/></button></div>
          </div>
        </div>}
    </div>
    {modal&&<Dialog title={t(modal)} t={t} close={()=>setModal(null)} busy={busy}>
      <form className="st-form" onSubmit={e=>{e.preventDefault();if(modal!=="instructions")void edit(modal==="rename"?{title:label.trim()}:{state:modal==="moveTrash"?"trash":"archive"});}}>
        {modal==="instructions"?<><p>{t("sessionHint")}</p><pre className="st-code">{instruction}</pre><button type="button" className="st-primary" onClick={()=>{copy(instruction);setModal(null);}}><Copy size={15}/>{t("copy")}</button></>:
        <>{modal==="rename"?<label>{t("title")}<input required autoFocus value={label} maxLength={120} onChange={e=>setLabel(e.target.value)}/></label>:<p>{thread.title} · {t("organize")}</p>}
          <div className="st-controls"><button type="button" className="st-soft" onClick={()=>setModal(null)}>{t("cancel")}</button>
            <button className="st-primary" disabled={busy||!label.trim()}>{t(modal==="rename"?"save":modal)}</button></div></>}
      </form>
    </Dialog>}
  </div>;
}
