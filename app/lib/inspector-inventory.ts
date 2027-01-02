import type {MemoryService} from "../../src/storage/service";

const limit=50;
function edgeList(rows:Record<string,unknown>[]){
  return rows.map(e=>({id:Number(e.id),from:String(e.from_id),to:String(e.to_id),
    kind:String(e.kind),weight:Number(e.weight),coactivation_count:Number(e.coactivation_count)}));
}
type View="preview"|"timeline";
/** A read-only, bounded snapshot. For a large graph pick a real hub from
 * recent edges, then resolve just its one-hop neighbourhood. A page cursor
 * is the last scanned rowid, independent of the dates on imported facts. */
export function inventoryPage(service:MemoryService,view:View,cursor:number,term:string){
  const {store}=service,{db}=store;
  const query=term.trim().toLowerCase();
  return db.transaction(()=>{
    const stats=store.stats(),small=stats.nodes<=limit&&stats.edges<=120;
    let next:number|null=null,moreEdges=false;
    let ids:string[]=[],edges:Record<string,unknown>[]=[];
    if(small){
      ids=db.prepare("SELECT id FROM memory_nodes ORDER BY id").pluck().all() as string[];
      edges=store.allEdges();
    }else if(view==="preview"){
      const recent=db.prepare("SELECT from_id,to_id FROM memory_edges ORDER BY id DESC LIMIT 180").all() as {from_id:string;to_id:string}[];
      const score=new Map<string,number>();
      for(const link of recent)for(const id of [link.from_id,link.to_id])score.set(id,(score.get(id)??0)+1);
      const focus=[...score].sort((a,b)=>b[1]-a[1])[0]?.[0];
      if(focus){
        const group=db.prepare("SELECT * FROM memory_edges WHERE from_id=? OR to_id=? ORDER BY id LIMIT 41").all(focus,focus);
        moreEdges=group.length>40;
        edges=group.slice(0,40) as Record<string,unknown>[];
        ids=[...new Set([focus,...edges.flatMap(e=>[String(e.from_id),String(e.to_id)])])];
      }else ids=db.prepare("SELECT id FROM memory_nodes ORDER BY rowid DESC LIMIT 1").pluck().all() as string[];
    }else{
      // An explicit conflict jump should find an old row on the first page.
      // Keep ordinary substring matches and suppress duplicates across cursors.
      const exact=term.trim();
      if(!cursor&&exact&&db.prepare("SELECT 1 FROM memory_nodes WHERE id=?").get(exact))ids.push(exact);
      const scan=db.prepare("SELECT rowid AS seq,id,topic FROM memory_nodes WHERE rowid<? ORDER BY rowid DESC LIMIT 5001");
      let last=0,checked=0;
      for(const row of scan.iterate(cursor||Number.MAX_SAFE_INTEGER) as Iterable<{seq:number;id:string;topic:string}>){
        if(ids.length===limit||checked>=5000){next=last;break;}
        checked++;last=row.seq;
        if(exact&&row.id===exact)continue;
        if(query&&![row.id,row.topic].some(v=>v.toLowerCase().includes(query))&&
          !String(store.getNode(row.id)?.content??"").toLowerCase().includes(query))continue;
        ids.push(row.id);
      }
      if(ids.length){
        const slots=ids.map(()=>"?").join(",");
        const rows=db.prepare(`SELECT * FROM memory_edges WHERE from_id IN (${slots}) OR to_id IN (${slots}) ORDER BY id LIMIT 121`).all(...ids,...ids);
        moreEdges=rows.length>120;
        edges=rows.slice(0,120) as Record<string,unknown>[];
      }
    }
    const state=db.prepare("SELECT session_id,archived_at FROM memory_nodes WHERE id=?");
    const paused=store.pausedSessions();
    const nodes=service.timeline(ids).map(n=>{
      const row=state.get(n.id) as {session_id:string;archived_at:string|null};
      return {...n,archived_at:row.archived_at,paused:!n.is_guardrail&&paused.has(row.session_id),
        ...(view==="preview"&&!small?{content:n.content.slice(0,500).replace(/[\uD800-\uDFFF]/gu,"")}:{} )};
    });
    return {stats,nodes,edges:edgeList(edges),page:{view,small,next,moreEdges}};
  })();
}
