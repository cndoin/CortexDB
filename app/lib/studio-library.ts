import { screenForStorage } from "../../src/engine/redact";
import { decryptText, encryptText, isEncrypted } from "../../src/storage/encryption";
import { MemoryService } from "../../src/storage/service";
import { STUDIO_SCHEMA } from "../../src/storage/studio-schema";
import { WriteRequestKeyConflict } from "../../src/storage/operation-errors";
import { isSender, maxLines, maxText, validText, type Message, type Sender, type Thread } from "../studio/model";

export class StudioError extends Error {
  constructor(public code:string,public status=400){super(code);}
}
type Input = Record<string,unknown>;
type Row = {id:string;session_id:string;recorded_at:string;source_authority:string;author?:string;saved?:number};
type Meta = {id:string;title:string;pinned:number;state:Thread["state"];version:number;created:string};
const active = "m.archived_at IS NULL AND m.invalidated_at IS NULL AND m.is_guardrail=0 AND (m.valid_to IS NULL OR m.valid_to>@now) AND m.valid_from<=@now AND m.recorded_at<=@now";
const sessions = "length(m.session_id)<=256 AND m.session_id NOT GLOB 'scoped-task:*' "+
  "AND instr(m.session_id,char(0))=0 AND m.session_id NOT GLOB ('*['||char(1)||'-'||char(31)||']*') "+
  "AND (m.session_id='' OR trim(m.session_id)<>'')";
function session(value:unknown) {
  if(typeof value!=="string"||!value.trim()||!validText(value)||[...value].length>256||value.startsWith("scoped-task:")||/[\u0000-\u001f]/.test(value))throw new StudioError("invalid");
  return value;
}
function checkPlaintext(value:string){
  // SQLite LIKE used by integrity and transfer checks is ASCII case-insensitive.
  if(/^cdbe1:/i.test(value.trim()))throw new StudioError("invalid");
}
function title(value:unknown,plaintext=false){
  if(typeof value!=="string"||value.length>120||!value.trim()||!validText(value)||/[\u0000-\u001f]/.test(value))throw new StudioError("invalid");
  const text=screenForStorage(value.trim()).content;
  if(plaintext)checkPlaintext(text);
  return text;
}
function sender(row:Row):Sender {
  return isSender(row.author)?row.author:row.source_authority==="USER_STATED"?"me":"mcp";
}
const uuid=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** Validate before opening a potentially new database. In particular, an
 * invalid import must not create an apparently configured shared space. */
export function checkStudioInput(body:Input,plaintext=false){
  const {action,id}=body;
  const integer=(n:unknown,min:number,max:number)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=min&&n<=max;
  if(action==="list"){
    if(body.offset!==undefined&&!integer(body.offset,0,1000000))throw new StudioError("invalid");
    return;
  }
  if(id!=="")session(id);
  if(action==="read"){
    if(body.limit!==undefined&&!integer(body.limit,1,1000))throw new StudioError("invalid");
    if(body.before!==undefined&&typeof body.before!=="string")throw new StudioError("invalid");
  }else if(action==="start"||action==="append"){
    if(!Array.isArray(body.lines)||(!body.lines.length&&action!=="start")||
      typeof body.request!=="string"||!uuid.test(body.request))throw new StudioError("invalid");
    if(body.lines.length>maxLines)throw new StudioError("size",413);
    if(action==="start"){
      if(typeof id!=="string"||!uuid.test(id))throw new StudioError("invalid");
      title(body.title,plaintext);
    }
    for(const line of body.lines){
      if(!line||!isSender(line.author)||typeof line.text!=="string"||!line.text.trim()||!validText(line.text))throw new StudioError("invalid");
      if(line.text.length>maxText)throw new StudioError("size",413);
      if(plaintext)checkPlaintext(line.text);
    }
  }else if(action==="save"){
    if(typeof body.node!=="string"||typeof body.saved!=="boolean")throw new StudioError("invalid");
  }else if(action==="edit"){
    if(body.title===undefined&&body.state===undefined&&body.pinned===undefined)throw new StudioError("invalid");
    if(body.state!==undefined&&(typeof body.state!=="string"||!["inbox","archive","trash"].includes(body.state)))throw new StudioError("invalid");
    if(body.pinned!==undefined&&typeof body.pinned!=="boolean")throw new StudioError("invalid");
    if(body.title!==undefined)title(body.title,plaintext);
  }else throw new StudioError("invalid");
}

/** The existing memory engine owns message text, screening, history and search.
 * Only view preferences and explicit source labels live in Studio tables.
 * Inbox, archive and trash are organizational views, never engine deletions. */
export function runStudio(service:MemoryService,body:Input) {
  checkStudioInput(body,!service.store.encryptionKeyPresent);
  const {store}=service, {db}=store;
  const now=new Date().toISOString();
  const key=store.encryptionKeyForLedger;
  const encodeTitle=(value:unknown)=>{
    const text=title(value);
    return key?encryptText(text,key):text;
  };
  const decodeTitle=(value:string|null)=>{
    if(!value)return "";
    if(isEncrypted(value)&&!key)throw new StudioError("locked",403);
    return key?decryptText(value,key):value;
  };
  const configured=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_threads'").get();
  const lines=configured?"LEFT JOIN studio_line_info l ON l.node=m.id":"";
  const info=configured?"l.author,l.saved":"NULL AS author,0 AS saved";
  const getText=(id:string)=>String(store.getNode(id)?.content??"");
  const metadata=(id:string)=>db.prepare("SELECT * FROM studio_threads WHERE id=?").get(id) as Meta|undefined;
  const exists=(id:string)=>db.prepare("SELECT 1 FROM memory_nodes m WHERE m.session_id=@id AND "+active+" LIMIT 1").get({id,now});
  if(body.action==="list"){
    const offset=body.offset??0;
    return db.transaction(()=>{
      // Select only a single preview per visible session. No message bodies are
      // aggregated, serialized or decrypted for sessions outside this page.
      const meta=configured?"SELECT * FROM studio_threads":"SELECT NULL AS id,'' AS title,0 AS pinned,'inbox' AS state,0 AS version,'' AS created WHERE 0";
      const groups=db.prepare(`WITH meta AS (${meta}), counts AS (
        SELECT m.session_id AS id,COUNT(*) AS n,MAX(m.recorded_at) AS latest FROM memory_nodes m
        WHERE ${active} AND ${sessions} GROUP BY m.session_id
      ), ids AS (SELECT id FROM counts UNION SELECT id FROM meta)
      SELECT ids.id,meta.title,meta.pinned,meta.state,meta.version,coalesce(counts.latest,meta.created) AS at,
        coalesce(counts.n,0) AS count FROM ids
      LEFT JOIN counts USING(id) LEFT JOIN meta USING(id)
      ORDER BY coalesce(meta.pinned,0) DESC, at DESC, ids.id LIMIT 101 OFFSET @offset`).all({now,offset}) as (Meta&{at:string;count:number})[];
      const recent=db.prepare(`SELECT m.id,m.source_authority,${info} FROM memory_nodes m ${lines}
        WHERE m.session_id=@id AND ${active} ORDER BY m.recorded_at DESC,m.rowid DESC LIMIT 12`);
      const threads:Thread[]=groups.slice(0,100).map(g=>{
        const rows=recent.all({id:g.id,now}) as Row[];
        const preview=rows[0]?getText(rows[0].id).slice(0,180):"";
        return {id:g.id,title:decodeTitle(g.title)||(!g.id?"":preview.slice(0,56)||g.id),pinned:!!g.pinned,state:g.state??"inbox",
          version:g.version??0,at:g.at,count:g.count,authors:[...new Set(rows.map(sender))],preview};
      });
      return {threads,more:groups.length>100,encrypted:store.encryptionKeyPresent};
    })();
  }
  const id=body.id===""?"":session(body.id);
  if(body.action==="read"){
    const limit=Number(body.limit??80);
    return db.transaction(()=>{
      const params:Record<string,unknown>={id,now,limit:limit+1};
      let earlier="";
      if(body.before!==undefined){
        const anchor=db.prepare("SELECT recorded_at,rowid FROM memory_nodes WHERE id=? AND session_id=?")
          .get(body.before,id) as {recorded_at:string;rowid:number}|undefined;
        if(!anchor)throw new StudioError("conflict",409);
        earlier=" AND (m.recorded_at,m.rowid)<(@date,@before)";
        params.date=anchor.recorded_at;params.before=anchor.rowid;
      }
      const rows=db.prepare(`SELECT m.id,m.recorded_at,m.source_authority,${info} FROM memory_nodes m ${lines}
        WHERE m.session_id=@id AND ${active}${earlier} ORDER BY m.recorded_at DESC,m.rowid DESC LIMIT @limit`).all(params) as Row[];
      const messages:Message[]=rows.slice(0,limit).reverse().map(row=>({
        id:row.id,text:getText(row.id),author:sender(row),at:row.recorded_at,saved:!!row.saved
      }));
      return {messages,more:rows.length>limit};
    })();
  }
  if(db.readonly)throw new StudioError("readOnly",403);
  return db.transaction(()=>{
    // Another connection may have rotated the key since this process opened.
    // Empty sessions and metadata-only edits do not pass through upsertNode.
    store.verifyCurrentKey();
    if(!configured)db.exec(STUDIO_SCHEMA);
    const meta=metadata(id);
    if(body.action==="start"||body.action==="append"){
      if(!Array.isArray(body.lines))throw new StudioError("invalid");
      const prefix="studio:"+body.request+":";
      // Existing receipts reserve the entire batch, including the final
      // length. A retry cannot silently append a suffix or change an author.
      const receipts=db.prepare("SELECT COUNT(*) FROM memory_write_requests WHERE request_id GLOB ?").pluck().get(prefix+"*") as number;
      if(receipts&&receipts!==body.lines.length)throw new StudioError("conflict",409);
      if(body.action==="start"){
        if(receipts){
          if(!meta||meta.version!==0||decodeTitle(meta.title)!==title(body.title))throw new StudioError("conflict",409);
        }else{
          if(meta||db.prepare("SELECT 1 FROM memory_nodes WHERE session_id=? LIMIT 1").get(id))throw new StudioError("conflict",409);
          db.prepare("INSERT INTO studio_threads(id,title,created) VALUES(?,?,?)").run(id,encodeTitle(body.title),now);
        }
      }else if(meta?meta.state!=="inbox":!exists(id))throw new StudioError("conflict",409);
      const insert=db.prepare("INSERT INTO studio_line_info(node,author) VALUES(?,?)");
      const prior=db.prepare("SELECT author FROM studio_line_info WHERE node=?").pluck();
      for(const [index,line] of body.lines.entries()){
        // Imported and forwarded labels are for display only. A transcript
        // claiming "user" is not a direct statement typed into this library.
        const source=body.action==="append"&&line.author==="me"?"USER_STATED":"AI_INFERRED";
        try{
          const result=service.upsert({content:line.text,session_id:id,source,request_id:prefix+index});
          if(receipts){
            if(!result.replayed||prior.get(result.node.id)!==line.author)throw new StudioError("conflict",409);
          }else insert.run(result.node.id,line.author);
        }catch(error){
          if(error instanceof WriteRequestKeyConflict)throw new StudioError("conflict",409);
          throw error;
        }
      }
      return {id};
    }
    if(!meta&&!exists(id))throw new StudioError("missing",404);
    if(body.action==="save"){
      const row=db.prepare(`SELECT m.source_authority FROM memory_nodes m WHERE m.id=@node AND m.session_id=@id AND ${active}`).get({id,node:body.node,now}) as Row|undefined;
      if(!row)throw new StudioError("missing",404);
      db.prepare(`INSERT INTO studio_line_info(node,author,saved) VALUES(?,?,?) ON CONFLICT(node) DO UPDATE SET saved=excluded.saved`)
        .run(body.node,sender(row),Number(body.saved));
      return {id};
    }
    if(body.version!==(meta?.version??0))throw new StudioError("conflict",409);
    const label=body.title===undefined?(meta?.title??""):encodeTitle(body.title);
    db.prepare(`INSERT INTO studio_threads(id,title,pinned,state,version,created) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,pinned=excluded.pinned,state=excluded.state,version=excluded.version`)
      .run(id,label,Number(body.pinned??meta?.pinned??0),body.state??meta?.state??"inbox",(meta?.version??0)+1,meta?.created??now);
    return {id};
  }).immediate();
}
