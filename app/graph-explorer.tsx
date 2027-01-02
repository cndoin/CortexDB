"use client";

import type {Copy} from "./inspector-copy";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ListFilter, ChevronDown, Search, Waypoints } from "lucide-react";
import {ConnectionFilters,GraphEvidence,stateLabel,relationLabel,type GraphCounts,type GraphRun,type GraphSource} from "./graph-evidence";
import type {RelationshipFilter} from "./lib/graph-page";
import RelationMap from "./relation-map";
import type { Locale } from "./i18n";
import type { ThemeMode } from "./theme";

interface Memory {
  id: string;
  content: string;
  topic: string;
  archived: boolean;
  invalidated: boolean;
  state?:string;
}
interface Page {
  nodes: Memory[];
  next: string | null;
}
export interface Neighbourhood {
  center: Memory;
  neighbours: Memory[];
  edges: { id: number; from_id: string; to_id: string; kind: string }[];
  next: number | null;
  counts?:GraphCounts;evidence?:GraphSource;
}

const button = "min-h-[44px] min-w-[44px] rounded border border-line px-3 py-2 text-xs text-text hover:bg-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40";
const input = "min-h-[44px] min-w-0 w-full rounded border border-line bg-ink px-3 py-2 text-sm text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
// An HTTP 200 is not evidence of a usable graph. Reject malformed pages
// before they leave the retryable loading state or display incorrect links.
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validMemory(value: unknown): value is Memory {
  return record(value) && typeof value.id === "string" && !!value.id &&
    typeof value.content === "string" && typeof value.topic === "string" &&
    typeof value.archived === "boolean" && typeof value.invalidated === "boolean";
}
function validPage(value: unknown, after: string): value is Page {
  if (!record(value) || !Array.isArray(value.nodes) || value.nodes.length > 50 ||
      !value.nodes.every(validMemory)) return false;
  const nodes = value.nodes;
  return new Set(nodes.map(node => node.id)).size === nodes.length &&
    !nodes.some(node => node.id === after) &&
    (value.next === null || (typeof value.next === "string" && nodes.length === 50 &&
      value.next !== after && nodes.at(-1)?.id === value.next));
}
function validNeighbourhood(value: unknown, focus: string, after: number): value is Neighbourhood {
  if (!record(value) || !validMemory(value.center) || value.center.id !== focus ||
      !Array.isArray(value.neighbours) || value.neighbours.length > 40 ||
      !value.neighbours.every(validMemory) || !Array.isArray(value.edges) || value.edges.length > 40) return false;
  const ids = new Set(value.neighbours.map(node => node.id));
  if (ids.has(focus) || ids.size !== value.neighbours.length) return false;
  ids.add(focus);
  let previous = after;
  const related = new Set<string>();
  for (const edge of value.edges) {
    if (!record(edge) || typeof edge.id !== "number" || !Number.isSafeInteger(edge.id) || edge.id <= previous ||
        typeof edge.from_id !== "string" || typeof edge.to_id !== "string" ||
        !ids.has(edge.from_id) || !ids.has(edge.to_id) ||
        (edge.from_id !== focus && edge.to_id !== focus) ||
        typeof edge.kind !== "string" || !edge.kind) return false;
    related.add(edge.from_id === focus ? edge.to_id : edge.from_id);
    previous = edge.id;
  }
  related.delete(focus);
  return value.neighbours.every(node => related.has(node.id)) &&
    (value.next === null || (value.edges.length === 40 && value.next === previous && previous > after));
}

type SourceNode = Pick<Memory,"id" | "content" | "topic"> & {
  current:boolean; invalidated_at:string|null; archived_at:string|null;paused?:boolean;future?:boolean;
};
type SourceEdge = { id:number; from:string; to:string; kind:string };
type GraphProps = { ix:Copy; locale:Locale; mode:ThemeMode; nodes:SourceNode[]; edges:SourceEdge[]; ready:boolean;moreEdges?:boolean;run?:GraphRun;group?:string|null;open?:(id:string)=>void;target?:string };

// The overview already fetched a snapshot. Use that snapshot for a starting
// point without requesting another inventory or changing the user's selection.
function initialGroup(nodes:SourceNode[], edges:SourceEdge[]): Neighbourhood | null {
  if (!nodes.length) return null;
  const index = new Map(nodes.map(n=>[n.id,n]));
  const counts=new Map<string,number>();
  for(const e of edges){
    if (!e.kind || !index.has(e.from) || !index.has(e.to)) continue;
    for(const id of new Set([e.from,e.to])) counts.set(id,(counts.get(id)??0)+1);
  }
  let best:SourceNode|undefined;
  for (const n of nodes) {
    if (!counts.has(n.id)) continue;
    if (!best || (n.current !== best.current ? n.current : counts.get(n.id)! > counts.get(best.id)!)) best=n;
  }
  if (!best) best=nodes[0];
  const id=best.id;
  const memory=(n:SourceNode):Memory=>({id:n.id,content:n.content,topic:n.topic??"",
    invalidated:n.invalidated_at!==null, archived:n.archived_at!==null,
    state:n.archived_at?"archived":n.invalidated_at?"invalidated":n.future?"future":!n.current?"expired":n.paused?"paused":"current"});
  const group=edges.filter(e=>(e.from===id || e.to===id) && e.kind && index.has(e.from) && index.has(e.to))
    .sort((a,b)=>a.id-b.id).slice(0,40);
  const neighbours=new Set(group.map(e=>e.from===id?e.to:e.from));
  neighbours.delete(id);
  return {center:memory(best),neighbours:Array.from(neighbours,key=>memory(index.get(key)!)),
    edges:group.map(e=>({id:e.id,from_id:e.from,to_id:e.to,kind:e.kind})),
    next:counts.get(id)!>40 ? group.at(-1)!.id : null};
}

function MemoryBadge({ node, zh, ix }: { ix:Copy; node: Memory; zh: boolean }) {
  if(node.state)return <span className="ix-graph-badge" data-state={node.state}>{stateLabel(node.state,zh,ix)}</span>;
  return <span title={zh ? "仅表示图谱接口的失效/归档标记，不判断有效时间。" : "Graph invalidation/archive flags only; no valid-time inference."} className="rounded-full border border-line px-2 py-0.5 text-[11px] text-muted">
    {node.archived ? (zh ? "已归档" : ix("Archived")) : node.invalidated ? (zh ? "已标记失效" : "Historical") : (zh ? "未标记失效" : "Unflagged")}
  </span>;
}

export default function GraphExplorer({ ix, locale, mode, nodes, edges, ready, moreEdges, run, open, group, target }:GraphProps) {
  const preview = useMemo(()=>initialGroup(nodes,edges),[nodes,edges]);
  const [cleared,setCleared]=useState(false);
  const [back,setBack]=useState<string[]>([]);
  const [forward,setForward]=useState<string[]>([]);
  const [hover,setHover]=useState("");
  const zh = locale === "zh";
  const [enabled, setEnabled] = useState(false);
  const [cursors, setCursors] = useState([""]);
  const after = cursors.at(-1)!;
  const [page, setPage] = useState<Page | null>(null);
  const [focus, setFocus] = useState(target??"");
  const [criteria,setCriteria]=useState<RelationshipFilter>({});
  const [lookup, setLookup] = useState(target??"");
  const [filter, setFilter] = useState("");
  const [edgeCursors, setEdgeCursors] = useState([0]);
  const edgeAfter = edgeCursors.at(-1)!;
  const [graph, setGraph] = useState<Neighbourhood | null>(null);
  const [pageError, setPageError] = useState(false);
  const [graphError, setGraphError] = useState(false);
  const [pageAttempt, setPageAttempt] = useState(0);
  const [graphAttempt, setGraphAttempt] = useState(0);
  const lookupInput = useRef<HTMLInputElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const focusDetailOnLoad = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setPage(null);
    setPageError(false);
    void fetch("/api/graph?" + new URLSearchParams({ after }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Graph page unavailable");
        const data: unknown = await response.json();
        if (!validPage(data, after)) throw new Error("Invalid graph inventory");
        if (!abort.signal.aborted) setPage(data);
      })
      .catch(() => { if (!abort.signal.aborted) setPageError(true); });
    return () => abort.abort();
  }, [enabled, after, pageAttempt]);

  useEffect(() => {
    if (!focus) return;
    const abort = new AbortController();
    setGraph(null);
    setGraphError(false);
    void fetch("/api/graph?" + new URLSearchParams({ focus, edge_after: String(edgeAfter),...criteria }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Relationships unavailable");
        const data: unknown = await response.json();
        if (!validNeighbourhood(data, focus, edgeAfter)) throw new Error("Invalid graph relationships");
        if (!abort.signal.aborted) setGraph(data);
      })
      .catch(() => { if (!abort.signal.aborted) setGraphError(true); });
    return () => abort.abort();
  }, [focus, edgeAfter, graphAttempt, criteria]);

  useEffect(() => {
    if (graph && focusDetailOnLoad.current) {
      focusDetailOnLoad.current = false;
      detailHeading.current?.focus();
    }
  }, [graph]);

  function select(id: string, moveFocus = false, travelling=false) {
    const target = id.trim();
    if (!target) return;
    const current=focus || (!cleared && ready ? preview?.center.id : undefined);
    if(!travelling && current!==target){
      if(current)setBack(stack=>[...stack.slice(-49),current]);
      setForward([]);
    }
    setHover("");
    setLookup(target);
    focusDetailOnLoad.current = moveFocus;
    if (target === focus && edgeAfter === 0) {
      if (graphError) setGraphAttempt(attempt => attempt + 1);
      else if (graph && moveFocus) {
        focusDetailOnLoad.current = false;
        detailHeading.current?.focus();
      }
      return;
    }
    setCriteria({});
    setFocus(target);
    setGraph(null);
    setGraphError(false);
    setEdgeCursors([0]);
  }

  function clearSelection() {
    focusDetailOnLoad.current = false;
    setCleared(true);
    setHover("");
    setBack([]);
    setForward([]);
    setCriteria({});
    setFocus("");
    setLookup("");
    setGraph(null);
    setGraphError(false);
    setEdgeCursors([0]);
    lookupInput.current?.focus();
  }

  const filtered = page?.nodes.filter(node => {
    const term = filter.trim().toLowerCase();
    return !term || [node.id, node.content, node.topic].some(value => value.toLowerCase().includes(term));
  }) ?? [];

  const view = focus ? graph : cleared || !ready || (enabled && filter.trim()) ? null : preview;
  const selectedId=view?.center.id;
  function travel(stack:string[], previous:boolean){
    const target=stack.at(-1);
    if(!target)return;
    if(previous) {
      setBack(back.slice(0,-1));
      if(focus)setForward([...forward,focus]);
    }else {
      setForward(forward.slice(0,-1));
      if(focus)setBack([...back,focus]);
    }
    select(target,true,true);
  }
  return <section className="ix-explorer" data-testid="graph-explorer">
    <div className="ix-explore-bar">
      <button className="ix-browse" onClick={()=>setEnabled(!enabled)} aria-expanded={enabled} aria-controls="ix-lookup">
        <ListFilter size={17}/>{zh?"浏览记忆关系":ix("Browse memory relationships")}<ChevronDown size={15}/>
      </button>
      <button className="ix-query-jump" onClick={()=>{
        document.getElementById("memory-search")?.scrollIntoView({block:"start"});
        document.getElementById("retrieve-query")?.focus({preventScroll:true});
      }}><Search size={16}/>{zh?"检索记忆":ix("Search memories")}</button>
      <div className="ix-trail">
        <button title={zh?"上一条记忆":ix("Back to previous memory")} onClick={()=>travel(back,true)} disabled={!back.length}><ArrowLeft size={17}/></button>
        <button title={zh?"下一条记忆":ix("Forward to next memory")} onClick={()=>travel(forward,false)} disabled={!forward.length}><ArrowRight size={17}/></button>
      </div>
    </div>
    <div id="ix-lookup" hidden={!enabled}>
      <form className="ix-lookup" onSubmit={(event)=>{event.preventDefault();select(lookup,true)}}>
        <label>
          <span>{zh?"记忆 ID":ix("Memory ID")}</span>
          <input ref={lookupInput} aria-label={zh?"记忆 ID":ix("Memory ID")} placeholder={zh?"输入完整记忆 ID":ix("Enter an exact memory ID")}
            className={input} value={lookup} maxLength={4096} onChange={event=>setLookup(event.target.value)}/>
        </label>
        <button className={button} disabled={!lookup.trim()} type="submit">{zh?"定位":ix("Find")}</button>
        {focus && <button className={button} type="button" onClick={clearSelection}>{zh?"清除选择":ix("Clear selection")}</button>}
      </form>
    </div>
    <div className="ix-explorer-grid" data-browser={enabled} data-focus={!!focus}>
      {enabled && <div data-testid="graph-inventory" className="ix-inventory space-y-2">
          <h3 className="text-sm font-semibold text-text">{zh ? "记忆清单" : ix("Memory inventory")}</h3>
          <p className="text-xs leading-relaxed text-muted">{zh ? "状态按本次读取时间计算。选择一条记忆查看来源和有效期。" : ix("Status reflects this snapshot. Select a memory for its source and validity.")}</p>
          <label className="block text-xs text-muted">
            {zh ? "筛选当前页" : ix("Filter current page")}
            <input aria-label={zh ? "筛选当前页" : ix("Filter current page")} value={filter} onChange={event => setFilter(event.target.value)}
              className={input + " mt-1"} placeholder={zh ? "内容、主题或 ID" : ix("Content, topic or ID")} maxLength={4096} />
          </label>
          {page && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span role="status">{zh ? `本页显示 ${filtered.length} / ${page.nodes.length} 条` : `Showing ${filtered.length} of ${page.nodes.length} on this page`}</span>
            {filter && <button className={button} onClick={() => setFilter("")}>{zh ? "清除筛选" : ix("Clear filter")}</button>}
          </div>}
          {pageError ? <>
            <p role="alert" className="text-xs text-text">{zh ? "无法加载记忆。" : ix("Could not load memories.")}</p>
            <button className={button} onClick={() => setPageAttempt(attempt => attempt + 1)}>{zh ? "重新加载清单" : ix("Retry inventory")}</button>
          </> : !page ? <p role="status" className="text-xs text-muted">{zh ? "加载中…" : ix("Loading…")}</p>
            : page.nodes.length === 0 ? <p className="text-xs text-muted">{zh ? "没有记忆。" : ix("No memories.")}</p>
            : filtered.length === 0 ? <p className="text-xs text-muted">{zh ? "当前页无匹配项。可清除筛选或切换页面。" : "No matches on this page. Clear the filter or browse another page."}</p>
            : <ul className="max-h-[410px] space-y-2 overflow-auto">
              {filtered.map(node => <li key={node.id}>
                <button onClick={event => select(node.id, event.detail === 0 || window.innerWidth<900)} aria-pressed={node.id === focus}
                  className={`block min-h-[44px] w-full rounded border px-3 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${node.id === focus ? "border-accent bg-panel" : "border-line hover:bg-panel"}`}>
                  <span className="line-clamp-3 break-words text-sm leading-snug text-text">{node.content || node.id}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted">
                    {node.topic && <span className="break-all">{node.topic}</span>}
                    <MemoryBadge node={node} zh={zh} ix={ix} />
                  </span>
                  {node.content && <span className="mt-1 block break-all font-mono text-[11px] text-muted">{node.id}</span>}
                </button>
              </li>)}
            </ul>}
          <div className="flex flex-wrap items-center gap-2">
            <button className={button} disabled={cursors.length < 2 || (!page && !pageError)} onClick={() => {
              setPage(null); setPageError(false); setCursors(cursors.slice(0, -1));
            }}>{zh ? "上一页" : ix("Previous")}</button>
            <span className="text-xs text-muted">{zh ? `第 ${cursors.length} 页` : `Page ${cursors.length}`}</span>
            <button className={button} disabled={!page?.next} onClick={() => {
              setCursors([...cursors, page!.next!]); setPage(null); setPageError(false);
            }}>{zh ? "下一页" : ix("Next")}</button>
          </div>
        </div>}
      <div data-testid="graph-detail" className="ix-detail">
        {graphError ? <div className="ix-map-message">
          <p role="alert">{zh?"加载这条记忆的关系时出错。":"Could not load relationships for this memory."}</p>
          <button className={button} onClick={()=>setGraphAttempt(value=>value+1)}>{zh?"重新加载关系":"Retry relationships"}</button>
        </div> : view ? <>
          {view.counts&&view.counts.total>0&&<ConnectionFilters zh={zh} ix={ix} counts={view.counts} filter={criteria} update={value=>{
            setCriteria(value);setGraph(null);setHover("");setEdgeCursors([0]);
          }}/>}
          {view.edges.length ? <RelationMap key={view.center.id+":"+edgeAfter} graph={view}
            mode={mode} zh={zh} ix={ix} select={id=>select(id)} highlighted={hover} highlight={setHover} />
            : <div className="ix-map-message"><Waypoints size={34}/><p>{view.counts?.total?(zh?"没有符合筛选条件的关联。":ix("No connections match these filters.")):(zh?"这条记忆没有关系。":ix("This memory has no relationships."))}</p></div>}
          <div className="ix-connections">
            <div className="ix-selected">
              <div><span>{focus?(zh?"当前选择":ix("Selected memory")):(zh?"起点":ix("Starting memory"))}</span>
                <MemoryBadge node={view.center} zh={zh} ix={ix}/></div>
              {focus ? <h3 ref={detailHeading} tabIndex={-1}>{view.center.content || view.center.id}</h3>
                : <p className="ix-preview">{view.center.content || view.center.id}</p>}
              <code>{view.center.id}</code>
              {view.center.topic && <span>{view.center.topic}</span>}
            </div>
            {view.evidence&&<GraphEvidence id={view.center.id} source={view.evidence} run={run} group={group} zh={zh} ix={ix} select={id=>select(id,true)} open={open}/>}
            {!focus&&<button className="ix-reveal" onClick={()=>select(view.center.id,true)}>{moreEdges||view.next!==null?
              (zh?"查看全部关系":ix("Browse all relationships")):(zh?"查看来源和有效期":ix("View source and validity"))}</button>}
            {view.edges.length>0 && <>
              <p className="ix-connections-label">{zh?"直接关联":ix("Direct connections")}<span>{view.edges.length}</span></p>
              <ul aria-label={zh?"关系列表":ix("Relationship list")}>
                {view.edges.map(edge=>{
                  const outgoing=edge.from_id===selectedId;
                  const id=outgoing?edge.to_id:edge.from_id;
                  const number=view.neighbours.findIndex(node=>node.id===id)+1;
                  const node=view.neighbours[number-1]??view.center;
                  return <li key={edge.id} data-flow={outgoing?"out":"in"} data-active={hover===id}
                    onMouseEnter={()=>setHover(id)} onMouseLeave={()=>setHover("")}>
                    <div>
                      <b>{number || "●"}</b>
                      <span title={zh?edge.kind:relationLabel(edge.kind,zh,ix)}>{outgoing?"→":"←"} {zh || ix("Supports")!=="Supports" ? relationLabel(edge.kind,zh,ix) : edge.kind}</span>
                      {node.archived && <span>{zh?"已归档":ix("Archived")}</span>}
                      {node.invalidated && <span>{zh?"已失效":ix("Invalidated")}</span>}
                    </div>
                    <button type="button" onFocus={()=>setHover(id)} onBlur={()=>setHover("")}
                      onClick={event=>select(id,event.detail===0 || window.innerWidth<900)}>
                      {node.content || id}
                    </button>
                  </li>;
                })}
              </ul>
            </>}
            {focus && (edgeCursors.length>1 || view.next!==null) && <div className="ix-edge-pages">
              <button className={button} disabled={edgeCursors.length<2} onClick={()=>{
                setGraph(null);setHover("");setEdgeCursors(edgeCursors.slice(0,-1));
              }}>{zh?"上一组关系":ix("Previous relationships")}</button>
              <span>{zh?`第 ${edgeCursors.length} 组`:`Group ${edgeCursors.length}`}</span>
              <button className={button} disabled={view.next==null} onClick={()=>{
                setEdgeCursors([...edgeCursors,view.next!]);setGraph(null);setHover("");
              }}>{zh?"下一组关系":ix("Next relationships")}</button>
            </div>}
          </div>
        </> : <div className="ix-map-message">
          <Waypoints size={34}/>
          <p role="status">{focus ? (zh?"加载关系中…":ix("Loading relationships…"))
            : cleared || enabled ? (zh?"选择一条记忆查看关系。":ix("Select a memory to see its relationships."))
            : !ready ? (zh?"打开记忆清单，按 ID 或内容查找记忆。":"Browse memories to find a record by ID or content.")
            : (zh?"当前库还没有关联。可以浏览记忆，或在下方检索。":ix("No connections yet. Browse your memories or search below."))}</p>
        </div>}
      </div>
    </div>
  </section>;
}
