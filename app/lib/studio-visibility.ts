import {createHash} from "node:crypto";
import type {MemoryService} from "../../src/storage/service";
import {eraseFacts} from "../../src/storage/erase";
import {StudioError} from "./studio-revisions";

/** Caller holds a read snapshot or BEGIN IMMEDIATE. Bind the preview to
 * the exact rows, metadata and body versions the user is about to erase.
 * Include inactive and archived rows, never follow links to other threads. */
export function eraseThread(service:MemoryService,id:string,body:Record<string,unknown>){
  const {store}=service,{db}=store;
  const thread=db.prepare("SELECT * FROM studio_threads WHERE id=? AND state='trash'").get(id) as
    {version:number}|undefined;
  if(!id||!thread||thread.version!==body.version)throw new StudioError("conflict",409);
  const hash=createHash("sha256").update(JSON.stringify(thread));
  const targets:{id:string}[]=[];
  let guardrails=0,bookmarks=0,inactive=0;
  const rows=db.prepare(`SELECT n.id,n.is_guardrail,n.content,n.recorded_at,n.created_commit,n.invalidated_at,n.archived_at,
    n.valid_from,n.valid_to,l.saved FROM memory_nodes n LEFT JOIN studio_line_info l ON l.node=n.id
    WHERE n.session_id=? ORDER BY n.id`).iterate(id);
  for(const row of rows as Iterable<{id:string;is_guardrail:number;saved:number;archived_at:string;invalidated_at:string}>){
    hash.update(JSON.stringify(row));
    if(row.is_guardrail){guardrails++;continue;}
    targets.push({id:row.id});
    if(row.saved)bookmarks++;
    if(row.archived_at||row.invalidated_at)inactive++;
  }
  const receipt=hash.digest("hex");
  const phrase="DELETE "+receipt.slice(0,6).toUpperCase();
  if(body.action==="erasePreview")return {count:targets.length,guardrails,bookmarks,inactive,receipt,phrase};
  if(body.action!=="erase"||body.receipt!==receipt||body.confirm!==phrase)throw new StudioError("conflict",409);
  const result=eraseFacts(db,targets,{now:Date.now(),encryptionKey:store.encryptionKeyForLedger});
  if(result.erased.length!==targets.length)throw new StudioError("conflict",409);
  db.prepare("DELETE FROM studio_threads WHERE id=?").run(id);
  db.prepare("DELETE FROM studio_imports WHERE id=?").run(id);
  db.prepare("DELETE FROM studio_paused WHERE id=?").run(id);
  service.refresh();
  return {id,erased:targets.length,guardrails};
}
