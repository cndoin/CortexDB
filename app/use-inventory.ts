"use client";
import {useCallback,useEffect,useRef,useState} from "react";
export interface MemoryNode {
  id:string;content:string;valid_from:string;valid_to:string|null;recorded_at:string;
  invalidated_at:string|null;archived_at:string|null;current:boolean;future:boolean;
  topic:string;is_guardrail:boolean;activity:number;paused?:boolean;
}
interface Edge {id:number;from:string;to:string;kind:string;weight:number;coactivation_count:number}
const empty={nodes:0,live:0,invalidated:0,edges:0,commits:0};
type Library={demo:boolean;sample:boolean;group:string|null;readOnly:boolean};
interface Page {
  nodes:MemoryNode[];edges:Edge[];stats:typeof empty;
  page?:{view:"preview"|"timeline";small:boolean;next:number|null;moreEdges:boolean};
  library?:Library;
}
async function fetchPage(view:"preview"|"timeline",signal:AbortSignal,cursor=0,query=""):Promise<Page>{
  const response=await fetch("/api/memories",{cache:"no-store",signal,headers:{
    "X-Cortex-Inventory":view,"X-Cortex-Cursor":String(cursor),
    "X-Cortex-Filter":encodeURIComponent(query.replace(/[\uD800-\uDFFF]/gu,""))
  }});
  if(!response.ok)throw Error("Memory inventory unavailable");
  const data=await response.json();
  if (!Array.isArray(data.nodes) || !data.nodes.every((node: MemoryNode) => node && typeof node.id === "string" &&
    typeof node.content === "string" && typeof node.valid_from === "string" &&
    (node.valid_to === null || typeof node.valid_to === "string") &&
    (node.invalidated_at === null || typeof node.invalidated_at === "string") &&
    typeof node.current === "boolean" && typeof node.future === "boolean" &&
    typeof node.is_guardrail === "boolean" && Number.isFinite(node.activity) &&
    (node.archived_at === null || typeof node.archived_at === "string")) ||
    !Array.isArray(data.edges) || !data.edges.every((edge: Edge) => edge &&
      Number.isSafeInteger(edge.id) && typeof edge.from === "string" &&
      typeof edge.to === "string" && typeof edge.kind === "string" && Number.isFinite(edge.weight)) ||
    !data.stats || !Object.keys(empty).every(key=>Number.isSafeInteger(data.stats[key])&&data.stats[key]>=0)||
    (data.page&&(data.page.view!==view||typeof data.page.small!=="boolean"||
      data.page.next!==null&&(!Number.isSafeInteger(data.page.next)||data.page.next<1||cursor&&data.page.next>=cursor))))
    throw Error("Invalid memory inventory");
  return data;
}
export function useInventory(timeline:boolean,query:string){
  const [start,setStart]=useState<Page|null>(null);
  const [page,setPage]=useState<Page|null>(null);
  const [inventoryState,setState]=useState<"loading"|"ready"|"error">("loading");
  const [stack,setStack]=useState([0]);
  const [reading,setReading]=useState(false);
  const [failure,setFailure]=useState(false);
  const [retry,setRetry]=useState(0);
  const active=useRef<AbortController|null>(null);
  const loadMemories=useCallback(async()=>{
    active.current?.abort();
    const ctl=active.current=new AbortController();
    setState("loading");setStart(null);setPage(null);setStack([0]);setFailure(false);
    try{
      const data=await fetchPage("preview",ctl.signal);
      if(!ctl.signal.aborted){setStart(data);setState("ready");}
    }catch{if(!ctl.signal.aborted)setState("error");}
  },[]);
  useEffect(()=>{void loadMemories();return()=>active.current?.abort();},[loadMemories]);
  useEffect(()=>{setStack([0]);setPage(null);},[query,timeline]);
  const paged=timeline&&start?.page?.small===false;
  const cursor=stack.at(-1)!;
  useEffect(()=>{
    if(!paged||!start)return;
    const ctl=new AbortController();
    setReading(true);setFailure(false);
    const timer=setTimeout(()=>{
      void fetchPage("timeline",ctl.signal,cursor,query).then(data=>{
        if(!ctl.signal.aborted)setPage(data);
      }).catch(()=>{if(!ctl.signal.aborted){setFailure(true);setPage(null);}})
        .finally(()=>{if(!ctl.signal.aborted)setReading(false);});
    },query?180:0);
    return()=>{clearTimeout(timer);ctl.abort();};
  },[paged,cursor,start,query,retry]);
  const data=paged?page:start;
  const next=page?.page?.next;
  return {inventoryState,loadMemories,library:start?.library,previewOnly:!paged&&start?.page?.small===false,nodes:data?.nodes??[],edges:data?.edges??[],
    stats:start?.stats??empty,moreEdges:!!data?.page?.moreEdges,
    paging:paged?{page:stack.length,reading:reading||!page&&!failure,failed:failure,canNext:!!next,canBack:stack.length>1,
      next:()=>{if(next){setPage(null);setStack([...stack,next]);}},
      back:()=>{if(stack.length>1){setPage(null);setStack(stack.slice(0,-1));}},
      retry:()=>setRetry(n=>n+1)}:null};
}
