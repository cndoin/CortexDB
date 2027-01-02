import type { Store } from "@/src/storage/store";
import { isCurrentlyTrue, toMillis } from "../../src/engine/temporal";
import { EDGE_KINDS } from "../../src/engine/types";

const NODE_PAGE_SIZE = 50;
const EDGE_PAGE_SIZE = 40;
type Status="current"|"invalidated"|"archived"|"expired"|"future"|"paused"|"scoped";
export type RelationshipFilter={kind?:string;direction?:"in"|"out";state?:Status;year?:string};
export function graphFilter(params:URLSearchParams):RelationshipFilter|null{
  const {kind,direction,state,year}=Object.fromEntries(params);
  if(kind!==undefined&&!EDGE_KINDS.some(item=>item===kind)||
    direction!==undefined&&!["in","out"].includes(direction)||
    state!==undefined&&!["current","invalidated","archived","expired","future","paused","scoped"].includes(state)||
    year!==undefined&&!/^\d{4}$/.test(year))return null;
  return {kind,direction,state,year} as RelationshipFilter;
}
type Metadata={valid_from:string;valid_to:string|null;invalidated_at:string|null;archived_at:string|null;session_id:string;is_guardrail:number};
function status(row:Metadata,now:number,paused:Map<string,string>):Status{
  if(row.archived_at!=null)return "archived";
  if(row.invalidated_at!=null)return "invalidated";
  if((toMillis(row.valid_from)??0)>now)return "future";
  if(!isCurrentlyTrue(row,now))return "expired";
  if(!row.is_guardrail&&row.session_id.startsWith("scoped-task:"))return "scoped";
  if(!row.is_guardrail&&paused.has(row.session_id))return "paused";
  return "current";
}
type Link={id:number;from_id:string;to_id:string;kind:string};
const add=(bucket:Record<string,number>,key:string)=>{bucket[key]=(bucket[key]??0)+1;};

/** One SQLite snapshot. Aggregate only the incident edges and their temporal
 * metadata. Decrypt at most a page of messages. Filtering happens before the
 * cursor, so changing a filter never hides matches on later pages. */
export function readGraphPage(store:Store,focus:string|null,after:string|null,edgeAfter:number,filter:RelationshipFilter={},now=Date.now()){
  const {db}=store;
  return db.transaction(()=>{
    const paused=store.pausedSessions();
    const summary=(row:Record<string,unknown>)=>({
      id:String(row.id),content:String(row.content??""),topic:String(row.topic??""),
      archived:row.archived_at!=null,invalidated:row.invalidated_at!=null,
      state:status(row as Metadata,now,paused)
    });
    if(focus===null){
      const rows=(after
        ?db.prepare("SELECT id FROM memory_nodes WHERE id > ? ORDER BY id LIMIT ?").all(after,NODE_PAGE_SIZE+1)
        :db.prepare("SELECT id FROM memory_nodes ORDER BY id LIMIT ?").all(NODE_PAGE_SIZE+1)) as {id:string}[];
      const page=rows.slice(0,NODE_PAGE_SIZE);
      return {nodes:page.map(({id})=>summary(store.getNode(id)!)),next:rows.length>NODE_PAGE_SIZE?page.at(-1)!.id:null};
    }
    const center=store.getNode(focus);
    if(!center)return null;
    const table=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    const meta=table("studio_entry")?db.prepare(`SELECT p.id AS previous,a.id AS anchor,e.display_at,e.copied_at FROM studio_entry e
      LEFT JOIN memory_nodes p ON p.id=e.previous AND p.session_id=@session AND p.is_guardrail=0
      LEFT JOIN memory_nodes a ON a.id=e.anchor AND a.session_id=@session AND a.is_guardrail=0
      WHERE e.node=@focus`).get({focus,session:center.session_id}) as
      {previous:string|null;anchor:string|null;display_at:string|null;copied_at:string|null}|undefined:undefined;
    const speaker=table("studio_line_info")?db.prepare("SELECT author FROM studio_line_info WHERE node=?").pluck():null;
    const author=speaker?.get(focus),original=meta?.anchor?speaker?.get(meta.anchor):null;
    const bucket=():Record<string,number>=>Object.create(null);
    const counts={total:0,matching:0,kind:bucket(),state:bucket(),direction:bucket(),year:bucket()};
    const rows=db.prepare(`SELECT e.id,e.from_id,e.to_id,e.kind,
      n.valid_from,n.valid_to,n.invalidated_at,n.archived_at,n.session_id,n.is_guardrail
      FROM memory_edges AS e JOIN memory_nodes AS n ON n.id=CASE WHEN e.from_id=@id THEN e.to_id ELSE e.from_id END
      WHERE e.from_id=@id OR e.to_id=@id ORDER BY e.id`).iterate({id:focus}) as Iterable<Metadata&Link>;
    const edges:Link[]=[];
    let more=false;
    for(const row of rows){
      const {id,from_id,to_id,kind}=row;
      const direction=from_id===focus?"out":"in",state=status(row,now,paused),year=row.valid_from.slice(0,4);
      counts.total++;
      add(counts.kind,kind);add(counts.state,state);add(counts.direction,direction);
      if(/^\d{4}$/.test(year))add(counts.year,year);
      if(filter.kind&&filter.kind!==kind||filter.state&&filter.state!==state||
        filter.direction&&filter.direction!==direction||filter.year&&filter.year!==year)continue;
      counts.matching++;
      if(id<=edgeAfter)continue;
      if(edges.length===EDGE_PAGE_SIZE){more=true;continue;}
      edges.push({id,from_id,to_id,kind});
    }
    const ids=[...new Set(edges.map(e=>e.from_id===focus?e.to_id:e.from_id))].filter(id=>id!==focus);
    const neighbours=ids.map(id=>summary(store.getNode(id)!));
    // Never send the raw database path, session ID or another library's
    // identifier. Studio resolves a valid target again when the user jumps.
    return {
      center:summary(center),neighbours,edges,counts,next:more?edges.at(-1)!.id:null,
      evidence:{recorded:String(center.recorded_at),from:String(center.valid_from),until:center.valid_to,
        authority:String(center.source_authority),guardrail:!!center.is_guardrail,
        paused:!center.is_guardrail&&paused.has(String(center.session_id)),commit:Number(center.created_commit),
        previous:meta?.previous??null,displayAt:meta?.display_at??null,copiedAt:meta?.copied_at??null,
        author:typeof author==="string"?author:null,originalAuthor:typeof original==="string"?original:null,
        conversation:!center.is_guardrail&&!String(center.session_id).startsWith("scoped-task:")&&center.archived_at==null}
    };
  })();
}
