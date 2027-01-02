"use client";
import {useState,type CSSProperties} from "react";
import {ArrowUpRight,Check,ChevronRight,Edit3,Network,Plus,Search,SlidersHorizontal,X,MessageSquare,Link2,Unlink2} from "lucide-react";
import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {agentLabel,memoryManual,memoryTargets,type AgentId} from "../memory-group-model";
import {colors,findAgent,members,operations,type Space} from "./spaces";
import {Avatar,Dialog,IconButton,SpaceIcon,Stack} from "./ui";
import {LinkPanel,useLinks} from "./connections";
import {useStudio} from "./state";

const tone=(space:Space)=>({"--tone":colors[space.color]} as CSSProperties);

export function SpaceForm({space,close}:{space?:Space;close:()=>void}){
  const {spaces,t,save,remove,status,profile}=useStudio();
  const [draft,setDraft]=useState<Space>(space??{name:"",label:"",people:{},color:spaces.length%colors.length,removed:[]});
  const [search,setSearch]=useState("");
  const [confirm,setConfirm]=useState(false);
  const [failed,setFailed]=useState(false);
  const [fallback]=useState(()=>"space-"+crypto.randomUUID().slice(0,8));
  function automatic(value:string){
    if(!value.trim())return "";
    const slug=value.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g,"")
      .replace(/[^a-z0-9]+/g,"-").slice(0,17).replace(/^-+|-+$/g,"");
    return isValidAgentGroupName(slug)?slug:fallback;
  }
  const duplicate=!space&&spaces.some(s=>s.name===draft.name);
  const full=!space&&spaces.length>=50;
  const valid=!!draft.label.trim()&&isValidAgentGroupName(draft.name)&&!duplicate&&!full;
  const choices=memoryTargets.filter(row=>findAgent(row,search));
  function role(id:AgentId,value:string){
    const people={...draft.people},removed=draft.removed.filter(other=>other!==id);
    if(!value){
      delete people[id];
      if(!memoryManual.has(id)&&(space?.people[id]||space?.removed.includes(id)||
        status?.groups.find(g=>g.name===draft.name)?.members.some(m=>m.agent===id)))removed.push(id);
    }else people[id]=value==="read-only"?"read-only":"read-write";
    setDraft({...draft,people,removed});
  }
  return <Dialog title={space?t("edit"):t("newSpace")} close={close} t={t} wide>
    <form className="st-form" onSubmit={e=>{e.preventDefault();if(valid&&!confirm){
      if(save({...draft,label:draft.label.trim()}))close();else setFailed(true);
    }}}>
      <div className="st-fields">
        <label>{t("spaceName")}<input autoFocus required maxLength={64} placeholder="Design" value={draft.label} onChange={e=>{
          const label=e.target.value;
          setDraft({...draft,label,name:!space&&draft.name===automatic(draft.label)?automatic(label):draft.name});
        }}/></label>
        <label>{t("slug")}<input required maxLength={17} placeholder="design" disabled={!!space} value={draft.name}
          onChange={e=>setDraft({...draft,name:e.target.value.toLowerCase()})}/></label>
      </div>
      <p className="st-tip" data-warn={full||!!draft.name&&!valid}>{t(full?"maxSpaces":duplicate?"duplicateSpace":"slugHint")}</p>
      <div className="st-swatches" aria-label={t("color")}>{colors.map((color,i)=><button type="button" key={i}
        style={{backgroundColor:color}} aria-label={t("color")+" "+(i+1)} aria-pressed={draft.color===i} onClick={()=>setDraft({...draft,color:i})}>
        {draft.color===i&&<Check size={15} strokeWidth={3}/>}</button>)}</div>
      <div className="st-between"><b>{t("people")} · {members(draft).length}</b><Stack ids={members(draft)} max={8}/></div>
      {!space&&profile==="default"&&!members(draft).length&&!search&&<button data-testid="studio-pair-preset" className="st-link" type="button"
        onClick={()=>setDraft({...draft,people:{codex:"read-write","claude-code":"read-only"}})}>
        <Link2 size={15}/>{t("tryPair")} · Codex → Claude Code
      </button>}
      <div className="st-search"><Search size={16}/><input placeholder={t("findAgent")} aria-label={t("findAgent")} value={search}
        onChange={e=>setSearch(e.target.value)} onKeyDown={e=>{if(e.key==="Enter")e.preventDefault();}}/></div>
      <div className="st-options">{choices.map(([id,label])=><div className="st-person" key={id}>
        <Avatar id={id}/><div><b>{label}</b>{memoryManual.has(id)&&<small>{t("manual")}</small>}</div>
        <select className="st-permission" data-access={draft.people[id]??"off"} value={draft.people[id]??""} aria-label={label}
          onChange={e=>role(id,e.target.value)}>
          <option value="">{t("off")}</option><option value="read-write">{t("writer")}</option><option value="read-only">{t("reader")}</option>
        </select>
      </div>)}{!choices.length&&<p>{t("noMatch")}</p>}</div>
      <p className="st-tip">{confirm?t("removeHint"):t("scopeHint")}</p>
      {failed&&<p role="alert" className="st-danger">{t("saveFailed")}</p>}
      <div className="st-controls">
        {space&&<button type="button" className="st-link st-danger" onClick={()=>{if(confirm){if(remove(space.name))close();else setFailed(true);}else setConfirm(true);}}>{confirm?t("done"):t("remove")}</button>}
        <button type="button" className="st-soft" onClick={()=>confirm?setConfirm(false):close()}>{t("cancel")}</button>
        {!confirm&&<button className="st-primary" disabled={!valid}>{t("save")}</button>}
      </div>
    </form>
  </Dialog>;
}

// Both endpoints are real controls. Curves only represent direct membership.
function Topology({spaces,focused,select}:{spaces:Space[];focused:Space;select:(s:Space)=>void}){
  const {t}=useStudio();
  const [agent,setAgent]=useState<AgentId|null>(null);
  const page=Math.floor(spaces.indexOf(focused)/4);
  const groups=spaces.slice(page*4,page*4+4);
  const everyone=[...new Set(groups.flatMap(members))];
  const [offset,setOffset]=useState(()=>Math.floor(Math.max(0,everyone.findIndex(id=>focused.people[id]))/7)*7);
  const first=offset<everyone.length?offset:0;
  const people=everyone.slice(first,first+7);
  const focus=agent&&people.includes(agent)?agent:null;
  const height=Math.max(310,people.length*61+32,groups.length*87+28);
  const row=(index:number,total:number)=> (index+.5)*100/total;
  const selected=(g:Space)=>focus?!!g.people[focus]:focused===g;
  return <div className="st-map" data-testid="studio-map">
    <div className="st-map-header"><span>{t("spaces")}</span>
      <span>{t("people")} · {everyone.length}</span></div>
    <div className="st-plot" style={{height}}>
      <svg className="st-edges" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        {groups.flatMap((g,i)=>people.map((id,j)=>{
          if(!g.people[id])return null;
          const start=row(i,groups.length),end=row(j,people.length),lit=focus?focus===id:g===focused;
          return <path key={g.name+id} d={`M 0 ${start} C 45 ${start},55 ${end},100 ${end}`}
            stroke={colors[g.color]} vectorEffect="non-scaling-stroke" fill="none" strokeWidth={lit?2.6:1.65}
            strokeDasharray={g.people[id]==="read-only"?"5 5":undefined} opacity={lit?1:.33}/>;
        }))}
      </svg>
      {groups.map((g,i)=><button key={g.name} className="st-node st-node-group" aria-pressed={selected(g)}
        style={{...tone(g),top:row(i,groups.length)+"%"}} onClick={()=>{setAgent(null);select(g);}}>
        <SpaceIcon space={g}/><span><b>{g.label}</b><small>{members(g).length} {t("people")}</small></span>
      </button>)}
      {people.map((id,j)=>{
        const belongs=spaces.filter(g=>g.people[id]);
        return <button key={id} className="st-node st-node-agent" aria-pressed={focus?id===focus:!!focused.people[id]}
          style={{...tone(belongs.find(g=>focused===g)??belongs[0]),top:row(j,people.length)+"%"}}
          onClick={()=>setAgent(focus===id?null:id)}>
          <Avatar id={id} size={29}/><b>{agentLabel(id)}</b>{belongs.length>1&&<em title={t("bridge")}>{belongs.length}</em>}
        </button>;
      })}
    </div>
    <div className="st-legend"><span>{t("writer")}</span><span>{t("reader")}</span>
      {everyone.length>7&&<button onClick={()=>setOffset(first+7>=everyone.length?0:first+7)}>{t("more")} · {1+Math.floor(first/7)}/{Math.ceil(everyone.length/7)}</button>}
    </div>
    {focus&&<div className="st-focus" role="status"><b>{agentLabel(focus)}</b>{spaces.filter(g=>g.people[focus]).map(g=>
      <button key={g.name} onClick={()=>select(g)}>{g.label} · {t(g.people[focus]==="read-only"?"reader":"writer")}</button>)}</div>}
  </div>;
}

export function NetworkView(){
  const {t,spaces,active,focusSpace,edit,access,status,token,go,setup,sample,connect,profile,selectProfile}=useStudio();
  const [switching,setSwitching]=useState(false);
  const links=useLinks(spaces);
  const current=spaces.find(s=>s.name===active)??spaces[0];
  const [a,setA]=useState<AgentId>("minimax-code"),[b,setB]=useState<AgentId>("deepseek-harness");
  const displayed=links.visible.find(s=>s.name===current?.name)??current;
  const overlap=links.visible.filter(g=>g.people[a]&&g.people[b]);
  const snapshot=status?.groups.find(g=>g.name===current?.name);
  const needsReview=snapshot?.members.some(m=>m.state!=="matching");
  return <div className="st-page st-net">
    <div className="st-title"><div><h1>{t("network")}</h1><p>{t("networkHint")}</p></div>
      <button className="st-primary" onClick={()=>edit()}><Plus size={17}/>{t("newSpace")}</button>
    </div>
    {status?.profiles?.length&&<div className="st-profile"><label>{t("instance")}
      <select value={profile} disabled={switching} onChange={async e=>{setSwitching(true);try{await selectProfile(e.target.value);}finally{setSwitching(false);}}}>
        <option value="default">{t("defaultProfile")}</option>
        {status.profiles.map(p=><option key={p.name} value={p.name}>{p.name} · {p.targets.map(agentLabel).join(" / ")}</option>)}
      </select></label><small>{t("profileHint")}</small></div>}
    {!current?<div className="st-blank"><Network size={42}/><h2>{t("newSpace")}</h2><p>{t("emptyGroup")}</p>
      <button className="st-soft" onClick={connect}><Link2 size={16}/>{t("connect")}</button>
    </div>:<>
      <div className="st-tabs">{spaces.map(s=><button key={s.name} aria-pressed={current===s} onClick={()=>focusSpace(s.name)}>
        <i style={{background:colors[s.color]}}/>{s.label}</button>)}</div>
      <div className="st-netgrid">
        <div>
          <div className="st-layers" role="group" aria-label={t("connections")}>
            {(["planView","configured","verifiedView"] as const).map(view=><button key={view} aria-pressed={view===links.layer} onClick={()=>links.setLayer(view)}>{t(view)}</button>)}
          </div>
          <p className="st-layer-note">{t(links.layer==="planView"?"planHint":links.layer==="configured"?"configHint":"checkedHint")}</p>
          <Topology key={current.name+links.layer} spaces={links.visible} focused={displayed} select={s=>focusSpace(s.name)}/>
          <div className="st-pair-card">
            <div className="st-pair">
              <select aria-label={t("source")+" 1"} value={a} onChange={e=>setA(e.target.value as AgentId)}>{memoryTargets.map(([id,label])=>
                <option key={id} disabled={id===b} value={id}>{label}</option>)}</select>
              {overlap.length?<Link2 size={20}/>:<Unlink2 size={20}/>}
              <select aria-label={t("source")+" 2"} value={b} onChange={e=>setB(e.target.value as AgentId)}>{memoryTargets.map(([id,label])=>
                <option key={id} disabled={id===a} value={id}>{label}</option>)}</select>
            </div>
            <div className="st-result" data-testid="studio-pair" role="status">
              {overlap.length?overlap.map(g=><button key={g.name} onClick={()=>focusSpace(g.name)}>{t(links.layer)} · {g.label} · {g.people[a]==="read-only"&&g.people[b]==="read-only"?t("bothRead"):<>{t(g.people[a]==="read-only"?"reader":"writer")} {g.people[a]===g.people[b]?(g.people[a]==="read-only"?"·":"↔"):g.people[a]==="read-only"?"←":"→"} {t(g.people[b]==="read-only"?"reader":"writer")}</>}</button>):<span>{t("spaces")} · 0</span>}
            </div>
          </div>
        </div>
        <div className="st-sheet" style={tone(current)}>
          <div className="st-between"><SpaceIcon space={current}/><IconButton label={t("edit")} action={()=>edit(current)}><Edit3 size={17}/></IconButton></div>
          <h2>{current.label}</h2><p className="st-tip">#{current.name} · {sample?t("example"):needsReview?t("check"):!status||operations(current,status).operations.length||!snapshot||members(current).some(id=>memoryManual.has(id))?t("draft"):t("configured")}</p>
          <div className="st-roster" data-layer={links.layer}>
            {!members(displayed).length&&<p className="st-tip">{t("noMembers")}</p>}
            {members(displayed).map(id=>{
            const member=snapshot?.members.find(m=>m.agent===id);
            return <button className="st-person" key={id} onClick={()=>setup(id,current)}>
              <Avatar id={id}/><div><b>{agentLabel(id)}</b><small>{t(links.layer==="verifiedView"?"verifiedView":memoryManual.has(id)?"manual":member?.state==="matching"&&(member.access??"read-write")===displayed.people[id]?"configured":member&&member.state!=="matching"?"check":"draft")}</small></div>
              <span>{t(displayed.people[id]==="read-only"?"reader":"writer")}</span><ChevronRight size={14}/>
            </button>;
          })}</div>
          <button className="st-link" onClick={()=>edit(current)}><Plus size={16}/>{t("addMember")}</button>
          <div className="st-sheet-actions">
            <button className="st-soft" onClick={()=>go("inbox",current.name)}><MessageSquare size={16}/>{t("open")}</button>
            <button className="st-primary" onClick={()=>access(current)}><SlidersHorizontal size={16}/>{t("setup")}</button>
          </div>
          <LinkPanel key={profile+current.name+JSON.stringify(current.people)} space={current} record={links.record} report={links.current(current)}/>
          <p className="st-tip">{sample?t("sampleHint"):token?t("scopeHint"):t("locked")}</p>
        </div>
      </div>
    </>}
  </div>;
}

export function Catalog(){
  const {t,setup,connect,token,status,sample}=useStudio();
  const [q,setQ]=useState(""),[filter,setFilter]=useState("all");
  const rows=memoryTargets.filter(row=>findAgent(row,q)&&(filter==="all"||memoryManual.has(row[0])===(filter==="manual")));
  return <div className="st-page">
    <div className="st-title"><div><h1>{t("agents")}</h1><p>{t("auto")} · {memoryTargets.length-memoryManual.size}　{t("manual")} · {memoryManual.size}</p></div>
      {!sample&&<button className="st-primary" onClick={connect}><Link2 size={16}/>{token?t("connected"):t("connect")}</button>}</div>
    <div className="st-catalog-tools"><div className="st-search"><Search size={16}/><input value={q} placeholder={t("findAgent")} aria-label={t("findAgent")} onChange={e=>setQ(e.target.value)}/>{q&&<button aria-label={t("close")} onClick={()=>setQ("")}><X size={14}/></button>}</div>
      <div className="st-tabs">{(["all","auto","manual"] as const).map(key=><button key={key} aria-pressed={filter===key} onClick={()=>setFilter(key)}>{t(key)}</button>)}</div></div>
    <div className="st-grid">{rows.map(([id,label])=><button className="st-agent-card" key={id} onClick={()=>setup(id)}>
      <Avatar id={id} size={39}/><div><b>{label}</b><small>{t(memoryManual.has(id)?"manual":status?.agents.find(a=>a.agent===id)?.private==="matching"?"configured":"auto")}</small></div><ArrowUpRight size={16}/>
    </button>)}</div>{!rows.length&&<p>{t("noMatch")}</p>}
  </div>;
}
