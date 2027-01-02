import {randomBytes} from "node:crypto";
import { screenForStorage } from "../../src/engine/redact";
import { decryptText, encryptText, isEncrypted } from "../../src/storage/encryption";
import { MemoryService } from "../../src/storage/service";
import { STUDIO_SCHEMA } from "../../src/storage/studio-schema";
import { WriteRequestKeyConflict } from "../../src/storage/operation-errors";
import { isSender, maxLines, maxText, maxNativeText, maxTranscriptLines, validDate, validText, type PendingImport, type Message, type Sender, type Thread } from "../studio/model";

import {repairFeed} from "./studio-repair";
import {findMessages,validateFind} from "./studio-search";
import {importBatch} from "./studio-import";
import {eraseThread} from "./studio-visibility";
import {StudioError,correctMemory,revisionHistory,sender,validateCorrection} from "./studio-revisions";
export {StudioError} from "./studio-revisions";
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
const uuid=/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

/** Validate before opening a potentially new database. In particular, an
 * invalid import must not create an apparently configured shared space. */
export function checkStudioInput(body:Input,plaintext=false){
  const {action,id}=body;
  const integer=(n:unknown,min:number,max:number)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=min&&n<=max;
  if(action==="list"){
    if(body.offset!==undefined&&!integer(body.offset,0,1000000))throw new StudioError("invalid");
    if(body.only!==undefined&&body.only!=="")session(body.only);
    return;
  }
  if(action==="find"){
    if(id!==undefined&&id!=="")session(id);
    validateFind(body);
    return;
  }
  if(action==="locate"){
    if(typeof body.node!=="string"||!body.node||body.node.length>4096||!validText(body.node))throw new StudioError("invalid");
    return;
  }
  if(action==="pendingCopy"){
    if(typeof body.digest!=="string"||!/^[a-f0-9]{64}$/.test(body.digest))throw new StudioError("invalid");
    return;
  }
  if(action==="checkCopy"||action==="reviewCopy"){
    if(typeof body.origin!=="string"||!/^[a-f0-9]{64}$/.test(body.origin))throw new StudioError("invalid");
    return;
  }
  if(action==="detached"||action==="repair"){
    if(id!==""||action==="repair"&&(typeof body.node!=="string"||typeof body.receipt!=="string"))throw new StudioError("invalid");
    return;
  }
  if(id!=="")session(id);
  if(action==="read"){
    if(body.limit!==undefined&&!integer(body.limit,1,1000))throw new StudioError("invalid");
    if(body.before!==undefined&&typeof body.before!=="string")throw new StudioError("invalid");
    if(body.around!==undefined&&(typeof body.around!=="string"||body.before!==undefined))throw new StudioError("invalid");
  }else if(action==="trace"){
    if(!Array.isArray(body.refs)||!body.refs.length||body.refs.length>maxLines||
      body.refs.some(item=>!item||typeof item.node!=="string"||!integer(item.revision,0,Number.MAX_SAFE_INTEGER)))throw new StudioError("invalid");
  }else if(action==="pause"||action==="erasePreview"||action==="erase"){
    if(!id||!integer(body.version,0,Number.MAX_SAFE_INTEGER))throw new StudioError("invalid");
    if(action==="pause"&&typeof body.paused!=="boolean")throw new StudioError("invalid");
    if(action==="erase"&&(typeof body.receipt!=="string"||typeof body.confirm!=="string"))throw new StudioError("invalid");
  }else if(action==="history"){
    if(typeof body.node!=="string"||!body.node)throw new StudioError("invalid");
  }else if(action==="correct"){
    validateCorrection(body.node,body.original,body.content,plaintext);
    if(body.copy!==undefined){
      const copy=body.copy as {from:unknown;to:unknown}|null;
      if(!copy||typeof copy!=="object"||body.effective!==undefined||[copy.from,copy.to].some(key=>typeof key!=="string"||!/^[a-f0-9]{64}$/.test(key)))throw new StudioError("invalid");
    }
    if(body.effective!==undefined&&!validDate(body.effective))throw new StudioError("invalid");
  }else if(action==="start"||action==="append"||action==="import"){
    if(!Array.isArray(body.lines)||(!body.lines.length&&action!=="start")||
      typeof body.request!=="string"||!uuid.test(body.request))throw new StudioError("invalid");
    if(body.lines.length>maxLines)throw new StudioError("size",413);
    if(action==="start"||action==="import"){
      if(typeof id!=="string"||!uuid.test(id))throw new StudioError("invalid");
      title(body.title,plaintext);
    }
    if(action==="import"&&(!integer(body.total,1,maxTranscriptLines)||!integer(body.parts,1,Number(body.total))||
      !integer(body.part,0,Number(body.parts)-1)||typeof body.digest!=="string"||!/^[a-f0-9]{64}$/.test(body.digest)))throw new StudioError("invalid");
    for(const line of body.lines){
      if(!line||!isSender(line.author)||typeof line.text!=="string"||!line.text.trim()||!validText(line.text))throw new StudioError("invalid");
      if(line.text.length>(action==="import"?maxNativeText:maxText))throw new StudioError("size",413);
      if(action==="import"&&((line.at!==undefined&&!validDate(line.at))||
        (line.saved!==undefined&&typeof line.saved!=="boolean")||
        (line.origin!==undefined&&(typeof line.origin!=="string"||!/^[a-f0-9]{64}$/.test(line.origin)))))throw new StudioError("invalid");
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
  const entries=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_entry'").get();
  const imports=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_imports'").get();
  const sources=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='studio_sources'").get();
  if(body.action==="pendingCopy"){
    if(!imports||!entries)return {receipt:null};
    const rows=db.prepare(`SELECT i.*,t.title,t.state FROM studio_imports i JOIN studio_threads t ON t.id=i.id
      WHERE i.digest=? AND EXISTS(SELECT 1 FROM memory_nodes m JOIN studio_entry e ON e.node=m.id
        WHERE m.session_id=i.id AND e.origin IS NOT NULL) LIMIT 2`).all(body.digest) as (PendingImport&Meta)[];
    if(rows.length>1||rows.length&&rows[0].state!=="inbox")throw new StudioError("conflict",409);
    return {receipt:rows.length?{...rows[0],title:decodeTitle(rows[0].title)}:null};
  }
  if(body.action==="reviewCopy"){
    if(!sources||!entries)return {status:"unknown"};
    // This response goes only to the authorized source reader. Never put the
    // source session id or a proposed new value in the receiving database.
    return db.transaction(()=>{
      const source=db.prepare(`SELECT m.session_id AS id,coalesce(e.anchor,m.id) AS anchor FROM studio_sources s
        JOIN memory_nodes m ON m.id=s.node AND m.created_commit=s.revision
        LEFT JOIN studio_entry e ON e.node=m.id
        WHERE s.token=@token AND m.is_guardrail=0 AND m.archived_at IS NULL AND ${sessions}`)
        .get({token:body.origin}) as {id:string;anchor:string}|undefined;
      if(!source)return {status:"unknown"};
      const matches=db.prepare(`SELECT m.id AS node,m.created_commit AS revision FROM memory_nodes m LEFT JOIN studio_entry e ON e.node=m.id
        WHERE m.session_id=@id AND (m.id=@anchor OR e.anchor=@anchor) AND ${active} LIMIT 2`)
        .all({...source,now}) as {node:string;revision:number}[];
      if(matches.length!==1)return {status:"unknown"};
      return {status:"available",id:source.id,...matches[0],text:String(store.getNode(matches[0].node)?.content??"")};
    })();
  }
  if(body.action==="checkCopy"){
    if(!sources)return {status:"unknown"};
    // An opaque match is only a freshness signal. The receiving party does
    // not obtain a source ID, library name, path, membership or later text.
    const row=db.prepare(`SELECT m.created_commit=s.revision AND ${active} AS current
      FROM studio_sources s JOIN memory_nodes m ON m.id=s.node
      WHERE s.token=@token AND ${sessions}`).get({token:body.origin,now}) as {current:number}|undefined;
    return {status:row?row.current?"current":"changed":"unknown"};
  }
  const lines=configured?"LEFT JOIN studio_line_info l ON l.node=m.id":"";
  const info=configured?"l.author,l.saved":"NULL AS author,0 AS saved";
  const getText=(id:string)=>String(store.getNode(id)?.content??"");
  const metadata=(id:string)=>db.prepare("SELECT * FROM studio_threads WHERE id=?").get(id) as Meta|undefined;
  const exists=(id:string)=>db.prepare("SELECT 1 FROM memory_nodes m WHERE m.session_id=@id AND "+active+" LIMIT 1").get({id,now});
  if(body.action==="locate"){
    return db.transaction(()=>{
      const original=db.prepare(`SELECT m.session_id AS id,m.id AS node,(${active}) AS live FROM memory_nodes m
        WHERE m.id=@node AND m.is_guardrail=0 AND ${sessions}`).get({node:body.node,now}) as
        {id:string;node:string;live:number}|undefined;
      if(!original)throw new StudioError("missing",404);
      if(original.live)return {id:original.id,node:original.node};
      if(entries){
        const anchor=db.prepare("SELECT anchor FROM studio_entry WHERE node=?").pluck().get(body.node)??body.node;
        const rows=db.prepare(`SELECT m.id FROM memory_nodes m LEFT JOIN studio_entry e ON e.node=m.id
          WHERE m.session_id=@id AND (m.id=@anchor OR e.anchor=@anchor) AND ${active} LIMIT 2`).pluck()
          .all({id:original.id,anchor,now}) as string[];
        if(rows.length===1)return {id:original.id,node:rows[0]};
      }
      throw new StudioError("missing",404);
    })();
  }
  if(body.action==="find")return findMessages(service,body,{active,sessions,configured,entries,decodeTitle});
  if(body.action==="list"){
    const offset=body.offset??0;
    return db.transaction(()=>{
      // Select only a single preview per visible session. No message bodies are
      // aggregated, serialized or decrypted for sessions outside this page.
      const meta=configured?"SELECT * FROM studio_threads":"SELECT NULL AS id,'' AS title,0 AS pinned,'inbox' AS state,0 AS version,'' AS created WHERE 0";
      const groups=db.prepare(`WITH meta AS (${meta}), counts AS (
        SELECT m.session_id AS id,COUNT(*) AS n,MAX(m.recorded_at) AS latest FROM memory_nodes m
        WHERE ${active} ${body.only!==undefined?"AND m.session_id=@only":""}
        GROUP BY m.session_id HAVING ${sessions}
      ), ids AS (SELECT id FROM counts UNION SELECT id FROM meta)
      SELECT ids.id,meta.title,meta.pinned,meta.state,meta.version,coalesce(counts.latest,meta.created) AS at,
        coalesce(counts.n,0) AS count FROM ids
      LEFT JOIN counts USING(id) LEFT JOIN meta USING(id) ${body.only!==undefined?"WHERE ids.id=@only":""}
      ORDER BY coalesce(meta.pinned,0) DESC, at DESC, ids.id LIMIT 101 OFFSET @offset`).all({now,offset,
        ...(body.only!==undefined?{only:body.only}:{})}) as (Meta&{at:string;count:number})[];
      const recent=db.prepare(`SELECT m.id,m.source_authority,${info} FROM memory_nodes m ${lines}
        WHERE m.session_id=@id AND ${active} ORDER BY m.recorded_at DESC,m.rowid DESC LIMIT 12`);
      const paused=store.pausedSessions();
      const pending=imports?db.prepare(`SELECT i.request,i.next,i.parts,i.total,i.digest${entries?`,
        EXISTS(SELECT 1 FROM memory_nodes m JOIN studio_entry e ON e.node=m.id
          WHERE m.session_id=i.id AND e.origin IS NOT NULL) AS forwarded`:""} FROM studio_imports i WHERE i.id=?`):null;
      const threads:Thread[]=groups.slice(0,100).map(g=>{
        const rows=recent.all({id:g.id,now}) as Row[];
        const pendingImport=pending?.get(g.id) as PendingImport|undefined;
        const preview=rows[0]?getText(rows[0].id).slice(0,180):"";
        return {id:g.id,title:decodeTitle(g.title)||(!g.id?"":preview.slice(0,56)||g.id),pinned:!!g.pinned,state:g.state??"inbox",
          version:g.version??0,...(pendingImport?{pendingImport:{...pendingImport,forwarded:!!pendingImport.forwarded}}:{}),...(paused.has(g.id)?{paused:true}:{}),at:g.at,count:g.count,authors:[...new Set(rows.map(sender))],preview};
      });
      // A future validity boundary can change what is visible even with no
      // new commits. Let the client refresh the corresponding page then.
      const boundary=db.prepare(`SELECT MIN(at) FROM (
        SELECT MIN(valid_from) AS at FROM memory_nodes WHERE valid_from>@now
        UNION ALL SELECT MIN(valid_to) FROM memory_nodes WHERE valid_to>@now
        UNION ALL SELECT MIN(recorded_at) FROM memory_nodes WHERE recorded_at>@now)`).pluck().get({now}) as string|null;
      return {threads,more:groups.length>100,encrypted:store.encryptionKeyPresent,
        ...(boundary?{nextChange:Date.parse(boundary)}:{})};
    })();
  }
  const id=body.id===""?"":session(body.id);
  if(body.action==="detached"||body.action==="repair")return repairFeed(service,body,configured);
  if(body.action==="erasePreview"){
    if(!configured)throw new StudioError("missing",404);
    return db.transaction(()=>eraseThread(service,id,body))();
  }
  if(body.action==="history")return revisionHistory(service,id,String(body.node),entries);
  if(body.action==="correct")return correctMemory(service,String(body.node),String(body.original),String(body.content),Date.now(),id,body.effective as string|undefined,body.copy as {from:string;to:string}|undefined);
  if(body.action==="read"){
    const limit=Number(body.limit??80);
    return db.transaction(()=>{
      const params:Record<string,unknown>={id,now,limit:limit+1};
      // A corrected message occupies the original slot. Tie-break using the
      // original rowid, including when an entire import used one millisecond.
      const join=entries?`LEFT JOIN studio_entry e ON e.node=m.id LEFT JOIN memory_nodes a
        ON a.id=e.anchor AND a.session_id=m.session_id AND a.is_guardrail=0
        LEFT JOIN studio_line_info p ON p.node=a.id`:"";
      const detail=entries?",e.previous,e.display_at,e.origin,e.copied_at,p.author AS speaker,a.source_authority AS initial":"";
      const date=entries?"coalesce(a.recorded_at,m.recorded_at)":"m.recorded_at";
      const pos=entries?"coalesce(a.rowid,m.rowid)":"m.rowid";
      let earlier="",before=body.before;
      if(body.around!==undefined){
        const target=db.prepare(`SELECT ${date} AS moment,${pos} AS slot,m.rowid AS seq FROM memory_nodes m ${join}
          WHERE m.id=@node AND m.session_id=@id AND ${active}`).get({id,node:body.around,now}) as
          {moment:string;slot:number;seq:number}|undefined;
        if(!target)throw new StudioError("conflict",409);
        before=db.prepare(`SELECT m.id FROM memory_nodes m ${join} WHERE m.session_id=@id AND ${active}
          AND (${date},${pos},m.rowid)>(@moment,@slot,@seq) ORDER BY ${date},${pos},m.rowid LIMIT 1 OFFSET @half`)
          .pluck().get({...target,id,now,half:Math.floor(limit/2)});
      }
      if(before!==undefined){
        const anchor=db.prepare(`SELECT ${date} AS recorded_at,${pos} AS slot,m.rowid AS seq FROM memory_nodes m ${join} WHERE m.id=? AND m.session_id=?`)
          .get(before,id) as {recorded_at:string;slot:number;seq:number}|undefined;
        if(!anchor)throw new StudioError("conflict",409);
        earlier=` AND (${date},${pos},m.rowid)<(@date,@before,@seq)`;
        params.date=anchor.recorded_at;params.before=anchor.slot;params.seq=anchor.seq;
      }
      const rows=db.prepare(`SELECT m.id,m.created_commit,${pos} AS slot,m.recorded_at,m.valid_to,m.source_authority,${info}${detail} FROM memory_nodes m ${lines} ${join}
        WHERE m.session_id=@id AND ${active}${earlier} ORDER BY ${date} DESC,${pos} DESC,m.rowid DESC LIMIT @limit`).all(params) as
          (Row&{slot:number;created_commit:number;valid_to?:string;previous?:string;display_at?:string;origin?:string;copied_at?:string;speaker?:string;initial?:string})[];
      const messages:Message[]=rows.slice(0,limit).reverse().map(row=>({
        id:row.id,text:getText(row.id),sequence:row.slot,revision:row.created_commit,author:sender(row),at:row.display_at??row.recorded_at,saved:!!row.saved,
        ...(row.valid_to?{until:row.valid_to}:{}),
        ...(row.previous?{previous:row.previous,editedAt:row.recorded_at,
          ...(row.initial?{originalAuthor:sender({author:row.speaker,source_authority:row.initial})}:{})}:{}),
        ...(row.origin?{origin:row.origin,copiedAt:row.copied_at}:{})
      }));
      return {messages,more:rows.length>limit,paused:store.pausedSessions().has(id),...(body.around!==undefined?{before:before??null}:{})};
    })();
  }
  if(db.readonly)throw new StudioError("readOnly",403);
  return db.transaction(()=>{
    // Another connection may have rotated the key since this process opened.
    // Empty sessions and metadata-only edits do not pass through upsertNode.
    store.verifyCurrentKey();
    if(!configured||!entries||!imports||!sources)db.exec(STUDIO_SCHEMA);
    const meta=metadata(id);
    if(body.action==="import")return importBatch(service,body,now,id,title(body.title),meta?decodeTitle(meta.title):null,meta?.state==="inbox",encodeTitle);
    if(db.prepare("SELECT 1 FROM studio_imports WHERE id=?").get(id)&&body.action!=="erase"&&
      (body.action!=="edit"||body.title!==undefined))throw new StudioError("conflict",409);
    if(body.action==="trace"){
      const verify=db.prepare(`SELECT 1 FROM memory_nodes m WHERE m.id=@node AND m.session_id=@id AND m.created_commit=@revision AND ${active}`);
      const add=db.prepare("INSERT OR IGNORE INTO studio_sources(token,node,revision) VALUES(?,?,?)");
      const find=db.prepare("SELECT token FROM studio_sources WHERE node=? AND revision=?").pluck();
      const origins=(body.refs as {node:string;revision:number}[]).map(({node,revision})=>{
        if(!verify.get({id,node,revision,now}))throw new StudioError("conflict",409);
        add.run(randomBytes(32).toString("hex"),node,revision);
        return String(find.get(node,revision));
      });
      return {origins};
    }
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
    if(body.action==="erase")return eraseThread(service,id,body);
    if(body.action==="save"){
      const row=db.prepare(`SELECT m.source_authority FROM memory_nodes m WHERE m.id=@node AND m.session_id=@id AND ${active}`).get({id,node:body.node,now}) as Row|undefined;
      if(!row)throw new StudioError("missing",404);
      db.prepare(`INSERT INTO studio_line_info(node,author,saved) VALUES(?,?,?) ON CONFLICT(node) DO UPDATE SET saved=excluded.saved`)
        .run(body.node,sender(row),Number(body.saved));
      // A bookmark follows the full revision chain, including a scheduled
      // successor. Never link unrelated sessions from imported metadata.
      const root=db.prepare("SELECT anchor FROM studio_entry WHERE node=?").pluck().get(body.node)??body.node;
      db.prepare(`UPDATE studio_line_info SET saved=? WHERE node IN (
        SELECT m.id FROM memory_nodes m LEFT JOIN studio_entry e ON e.node=m.id
        WHERE m.session_id=? AND m.is_guardrail=0 AND (m.id=? OR e.anchor=?))`)
        .run(Number(body.saved),id,root,root);
      return {id};
    }
    if(body.version!==(meta?.version??0))throw new StudioError("conflict",409);
    if(body.action==="pause"){
      if(body.paused)db.prepare("INSERT OR IGNORE INTO studio_paused(id,paused_at) VALUES(?,?)").run(id,now);
      else db.prepare("DELETE FROM studio_paused WHERE id=?").run(id);
      service.refresh();
    }
    const label=body.action==="pause"||body.title===undefined?(meta?.title??""):encodeTitle(body.title);
    const edit=body.action==="edit"?body:{};
    db.prepare(`INSERT INTO studio_threads(id,title,pinned,state,version,created) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,pinned=excluded.pinned,state=excluded.state,version=excluded.version`)
      .run(id,label,Number(edit.pinned??meta?.pinned??0),edit.state??meta?.state??"inbox",(meta?.version??0)+1,meta?.created??now);
    return {id};
  }).immediate();
}
