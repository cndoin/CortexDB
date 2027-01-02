import type {MemoryService} from "../../src/storage/service";
import {isSender,validDate,validText,type Sender,type ThreadState} from "../studio/model";
import {sender,StudioError} from "./studio-revisions";

type Input=Record<string,unknown>;
export type Hit={id:string;node:string;title:string;at:string;author:Sender;saved:boolean;state:ThreadState;snippet:string;paused:boolean};
export function validateFind(body:Input){
  if(typeof body.query!=="string"||body.query.length>320||!validText(body.query)||
    body.author!==undefined&&!isSender(body.author)||body.saved!==undefined&&typeof body.saved!=="boolean"||
    body.state!==undefined&&!(typeof body.state==="string"&&["inbox","trash","archive","pinned"].includes(body.state))||
    body.from!==undefined&&!validDate(body.from)||body.to!==undefined&&!validDate(body.to)||
    body.cursor!==undefined&&(typeof body.cursor!=="number"||!Number.isSafeInteger(body.cursor)||body.cursor<1))
    throw new StudioError("invalid");
}

type Row={seq:number;node:string;session_id:string;at:string;title:string;author?:string;source_authority:string;saved:number;state:ThreadState};
const fold=(s:string)=>s.normalize("NFKC").toLowerCase();
/** Bounded scan in storage order. This handles infix CJK, punctuation and
 * filenames and uses the store's own decryption path. No plaintext index,
 * search log or cross-library cache is created. */
export function findMessages(service:MemoryService,body:Input,layout:{
  active:string;sessions:string;configured:boolean;entries:boolean;decodeTitle:(s:string|null)=>string
}){
  const {store}=service,{db}=store;
  const {active,sessions,configured,entries,decodeTitle}=layout;
  const time=entries?"coalesce(e.display_at,m.recorded_at)":"m.recorded_at";
  const where=[active,sessions];
  const params:Record<string,unknown>={now:new Date().toISOString()};
  if(body.id!==undefined){params.id=body.id;where.push("m.session_id=@id");}
  if(body.cursor!==undefined){params.cursor=body.cursor;where.push("m.rowid<@cursor");}
  if(body.from!==undefined){params.from=body.from;where.push(time+">=@from");}
  if(body.to!==undefined){params.to=body.to;where.push(time+"<@to");}
  if(body.saved)where.push(configured?"l.saved=1":"0");
  if(body.state!==undefined){
    if(body.state==="pinned")where.push(configured?"t.pinned=1 AND t.state='inbox'":"0");
    else{params.state=body.state;where.push((configured?"coalesce(t.state,'inbox')":"'inbox'")+"=@state");}
  }
  const sql=`SELECT m.rowid seq,m.id node,m.session_id,${time} AS at,m.source_authority,
    ${configured?"t.title,coalesce(t.state,'inbox') state,l.author,l.saved":"'' title,'inbox' state,NULL author,0 saved"}
    FROM memory_nodes m
    ${entries?"LEFT JOIN studio_entry e ON e.node=m.id":""}
    ${configured?"LEFT JOIN studio_threads t ON t.id=m.session_id LEFT JOIN studio_line_info l ON l.node=m.id":""}
    WHERE ${where.join(" AND ")} ORDER BY m.rowid DESC LIMIT 2501`;
  const term=fold(String(body.query).trim());
  return db.transaction(()=>{
    const paused=store.pausedSessions();
    const hits:Hit[]=[];
    let cursor:number|null=null,scanned=0,last=0;
    const labels=new Map<string,string>();
    for(const row of db.prepare(sql).iterate(params) as Iterable<Row>){
      if(scanned===2500||hits.length===40){cursor=last;break;}
      last=row.seq;scanned++;
      const author=sender(row);
      if(body.author&&body.author!==author)continue;
      if(!labels.has(row.session_id))labels.set(row.session_id,decodeTitle(row.title));
      const title=labels.get(row.session_id)!;
      const text=String(store.getNode(row.node)?.content??"");
      const idx=term?fold(text).indexOf(term):0;
      if(idx<0&&!fold(title).includes(term))continue;
      const begin=Math.max(0,idx-55),end=Math.min(text.length,begin+Math.max(195,term.length+65));
      const snippet=(begin?"…":"")+text.slice(begin,end).replace(/[\uD800-\uDFFF]/gu,"")+(end<text.length?"…":"");
      hits.push({id:row.session_id,node:row.node,title:title||(row.session_id?text.slice(0,56).replace(/[\uD800-\uDFFF]/gu,""):""),
        snippet,at:row.at,author,saved:!!row.saved,state:row.state,paused:paused.has(row.session_id)});
    }
    return {hits,cursor,scanned};
  })();
}
