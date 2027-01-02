import {createHash} from "node:crypto";
import type {MemoryService,UpsertInput} from "../../src/storage/service";
import {decryptText} from "../../src/storage/encryption";
import {STUDIO_SCHEMA} from "../../src/storage/studio-schema";
import {StudioError} from "./studio-revisions";

export type Repair={node:string;before:string;current:string;title:string;receipt:string};
type Row={prior:string;node:string;session:string;title:string;saved:number;version:number};
// A single predecessor in a named Studio thread, a single live successor
// in the feed, one matching commit, no caller-owned write receipt. Even
// this pattern is only a suggestion. No data changes during discovery.
const candidates=`SELECT old.id prior,n.id node,old.session_id session,t.title,l.saved,t.version
  FROM memory_nodes n JOIN memory_edges e ON e.to_id=n.id AND e.kind='REPLACED_BY'
  JOIN memory_nodes old ON old.id=e.from_id
  JOIN studio_threads t ON t.id=old.session_id
  LEFT JOIN studio_line_info l ON l.node=old.id
  JOIN memory_commits c ON c.id=n.created_commit
  WHERE n.session_id='' AND n.source_authority='USER_STATED' AND n.is_guardrail=0 AND old.is_guardrail=0
  AND n.archived_at IS NULL AND n.invalidated_at IS NULL AND n.valid_to IS NULL AND n.valid_from=n.recorded_at
  AND n.recorded_at<=@now AND n.topic=old.topic AND old.archived_at IS NULL
  AND n.recorded_at=old.invalidated_at AND old.valid_to=n.valid_from AND t.state<>'trash'
  AND length(trim(old.session_id)) BETWEEN 1 AND 256 AND old.session_id NOT GLOB 'scoped-task:*'
  AND c.message='upsert '||n.id||' (replaces '||old.id||')'
  AND NOT EXISTS (SELECT 1 FROM memory_write_requests r WHERE r.commit_id=c.id)
  AND NOT EXISTS (SELECT 1 FROM studio_line_info s WHERE s.node=n.id)
  AND NOT EXISTS (SELECT 1 FROM memory_edges r WHERE r.to_id=n.id AND r.kind='REPLACED_BY' AND r.id<>e.id)
  AND NOT EXISTS (SELECT 1 FROM memory_edges r WHERE r.from_id=old.id AND r.kind='REPLACED_BY' AND r.id<>e.id)
  AND NOT EXISTS (SELECT 1 FROM memory_edges r WHERE r.from_id=n.id AND r.kind='REPLACED_BY')`;

export function repairFeed(service:MemoryService,body:Record<string,unknown>,configured:boolean){
  const {store}=service,{db}=store;
  const apply=body.action==="repair";
  if(apply&&db.readonly)throw new StudioError("readOnly",403);
  const work=db.transaction(()=>{
    if(!configured){if(apply)throw new StudioError("conflict",409);return {items:[]};}
    const rows=db.prepare(candidates+(apply?" AND n.id=@node":"")+" ORDER BY n.recorded_at DESC LIMIT 31")
      .all({now:new Date().toISOString(),...(apply?{node:body.node}:{})}) as Row[];
    const key=store.encryptionKeyForLedger;
    const items=rows.slice(0,30).map(row=>{
      const before=String(store.getNode(row.prior)?.content),current=String(store.getNode(row.node)?.content);
      const receipt=createHash("sha256").update(JSON.stringify([row,before,current])).digest("hex");
      return {node:row.node,before,current,receipt,title:(key&&row.title?decryptText(row.title,key):row.title)||row.session};
    });
    if(!apply)return {items,more:rows.length>30};
    if(rows.length!==1||items[0].receipt!==body.receipt)throw new StudioError("conflict",409);
    const row=rows[0],source=store.getNode(row.node)!;
    store.verifyCurrentKey();
    db.exec(STUDIO_SCHEMA);
    if(db.prepare("SELECT 1 FROM studio_imports WHERE id=?").get(row.session))throw new StudioError("conflict",409);
    // The engine records an auditable same-ID update, retaining both clocks,
    // the current value, links and all previous immutable row images.
    const result=service.upsert({id:row.node,content:items[0].current,source:"USER_STATED",session_id:row.session,
      topic:String(source.topic),valid_from:String(source.valid_from),recorded_at:String(source.recorded_at),
      memory_type:source.memory_type as UpsertInput["memory_type"]});
    if(result.node.content!==items[0].current)throw new StudioError("conflict",409);
    const entry=db.prepare("SELECT anchor,display_at FROM studio_entry WHERE node=?").get(row.prior) as
      {anchor:string|null;display_at:string|null}|undefined;
    db.prepare("INSERT INTO studio_entry(node,anchor,previous,display_at) VALUES(?,?,?,?)")
      .run(row.node,entry?.anchor??row.prior,row.prior,entry?.display_at??store.getNode(row.prior)?.recorded_at);
    db.prepare("INSERT INTO studio_line_info(node,author,saved) VALUES(?,'me',?)").run(row.node,row.saved??0);
    return {id:row.session};
  });
  return apply?work.immediate():work();
}
