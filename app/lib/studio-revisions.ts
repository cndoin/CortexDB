import type {MemoryService} from "../../src/storage/service";
import {STUDIO_SCHEMA} from "../../src/storage/studio-schema";
import {isSender,validText,type Message,type Sender} from "../studio/model";

export class StudioError extends Error {
  constructor(public code:string,public status=400){super(code);}
}
type Label={source_authority:string;author?:string|null};
export function sender(row:Label):Sender {
  return isSender(row.author)?row.author:row.source_authority==="USER_STATED"?"me":"mcp";
}
export function validateCorrection(node:unknown,original:unknown,content:unknown,plaintext:boolean){
  if(typeof node!=="string"||!node||typeof original!=="string"||typeof content!=="string"||
    !content.trim()||content.trim()===original.trim()||!validText(content)||content.length>64_000||
    (plaintext&&/^cdbe1:/i.test(content.trim())))throw new StudioError("invalid");
}

/** There is one writer for both UIs. Session, speaker, topic, bookmark and
 * time are resolved inside the same writer lock as the strict replacement. */
export function correctMemory(service:MemoryService,node:string,original:string,content:string,now:number,session?:string,effective?:string,copy?:{from:string;to:string}){
  const {store}=service,{db}=store;
  if(db.readonly)throw new StudioError("readOnly",403);
  validateCorrection(node,original,content,!store.encryptionKeyPresent);
  return service.withPinnedClock(now,()=>db.transaction(()=>{
    store.verifyCurrentKey();
    const row=store.getNode(node);
    if(!row||row.content!==original||row.invalidated_at!==null||row.archived_at||
      Number(row.is_guardrail)===1||row.valid_to!==null||Date.parse(String(row.valid_from))>=now||
      Date.parse(String(row.recorded_at))>now||typeof row.session_id!=="string"||
      row.session_id.startsWith("scoped-task:")||(session!==undefined&&session!==row.session_id))
      throw new StudioError("conflict",409);
    db.exec(STUDIO_SCHEMA);
    if(db.prepare("SELECT 1 FROM studio_imports WHERE id=?").get(row.session_id))throw new StudioError("conflict",409);
    const previous=db.prepare(`SELECT l.saved,e.anchor,e.display_at,e.origin,e.copied_at FROM memory_nodes n
      LEFT JOIN studio_line_info l ON l.node=n.id LEFT JOIN studio_entry e ON e.node=n.id WHERE n.id=?`)
      .get(node) as {saved:number|null;anchor:string|null;display_at:string|null;origin:string|null;copied_at:string|null};
    if(copy&&(!previous.origin||previous.origin!==copy.from||copy.from===copy.to||effective))throw new StudioError("conflict",409);
    // Strict engine replacements must be current. The scheduled variant
    // uses the same checked predecessor and writer lock, setting only its
    // validity end until the future successor becomes effective.
    if(effective!==undefined&&!(Date.parse(effective)>now))throw new StudioError("conflict",409);
    const result=service.upsert({content,source:copy?"AI_INFERRED":"USER_STATED",session_id:row.session_id,
      topic:String(row.topic??""),replaces:[node],...(effective?{valid_from:effective}:{strict_replaces:true})});
    if(!result.superseded.includes(node))throw new StudioError("conflict",409);
    const id=result.node.id;
    db.prepare("INSERT INTO studio_line_info(node,author,saved) VALUES(?,'me',?)").run(id,previous.saved??0);
    db.prepare("INSERT INTO studio_entry(node,anchor,previous,display_at,origin,copied_at) VALUES(?,?,?,?,?,?)")
      .run(id,previous.anchor??node,node,previous.display_at??row.recorded_at,copy?.to??previous.origin,copy?new Date(now).toISOString():previous.copied_at);
    return {id,superseded:result.superseded,replacement_outcomes:result.replacement_outcomes};
  }).immediate());
}

/** Walk only verified, same-session links. Never follow an imported pointer
 * into a different session, an erased row or an unrelated replacement. */
export function revisionHistory(service:MemoryService,id:string,node:string,hasEntries:boolean){
  const {store}=service,{db}=store;
  if(!hasEntries)throw new StudioError("missing",404);
  const statement=db.prepare(`SELECT m.id,m.source_authority,m.recorded_at,l.author,l.saved,
    (SELECT e.previous FROM studio_entry e JOIN memory_edges r ON r.from_id=e.previous
      AND r.to_id=e.node AND r.kind='REPLACED_BY' WHERE e.node=m.id) AS previous
    FROM memory_nodes m LEFT JOIN studio_line_info l ON l.node=m.id
    WHERE m.id=? AND m.session_id=? AND m.is_guardrail=0 AND m.archived_at IS NULL`);
  return db.transaction(()=>{
    const versions:Message[]=[],seen=new Set<string>();
    let cursor:string|null=node;
    while(cursor&&!seen.has(cursor)&&versions.length<100){
      const row=statement.get(cursor,id) as (Label&{id:string;recorded_at:string;saved:number;previous:string|null})|undefined;
      if(!row)break;
      seen.add(row.id);
      versions.push({id:row.id,text:String(store.getNode(row.id)?.content??""),at:row.recorded_at,author:sender(row),saved:!!row.saved});
      cursor=row.previous;
    }
    if(!versions.length)throw new StudioError("missing",404);
    return {versions,more:!!cursor&&versions.length===100};
  })();
}
