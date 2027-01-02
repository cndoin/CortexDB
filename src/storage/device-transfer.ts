import type {Database} from "better-sqlite3";
import {MemoryService} from "./service.js";
import {STUDIO_SCHEMA} from "./studio-schema.js";
import {STORAGE_SCHEMA_VERSION} from "./store.js";
import {inspectConnection} from "./maintenance.js";
import {readEntities} from "./entity-directory.js";
import {parseExport} from "./portability.js";
import {runtimePins,taskReference} from "./candidate-review.js";
import {parseUniqueJson} from "../sdk/unique-json.js";

/** A device transfer carries application data and history. It deliberately has no SQL,
 * machine paths, executable registrations, sync replica identity or derived indexes.
 * All tables and named columns below are local constants, never supplied by the file. */
const columns={
  memory_ids:"id",
  memory_erased_ids:"id",
  memory_nodes:"id,content,valid_from,valid_to,recorded_at,invalidated_at,source_authority,alpha,validation_count,last_activated_at,is_guardrail,session_id,topic,memory_type,archived_at,created_commit",
  memory_edges:"id,from_id,to_id,kind,weight,coactivation_count",
  memory_commits:"id,hash,message,created_at,parent_id,reverted,rollback_format",
  commit_ops:"id,commit_id,seq,op,target_kind,target_id,before_json,after_json",
  memory_write_requests:"request_id,fingerprint,commit_id,result_json",
  memory_redirects:"from_id,to_id,effective_at,recorded_at",
  studio_threads:"id,title,pinned,state,version,created",
  studio_line_info:"node,author,saved",
  studio_entry:"node,anchor,previous,display_at,origin,copied_at",
  studio_paused:"id,paused_at",
  studio_imports:"id,request,next,parts,total,digest",
  studio_sources:"token,node,revision",
  candidate_review:"id,request_id,fingerprint,state,payload,created_at,reviewed_at,node_id",
  entity_directory:"id,revision,payload",
  route_feedback:"id,request_id,intent,path,helpful",
} as const;
type Table=keyof typeof columns;
const tables=Object.keys(columns) as Table[];
type Value=string|number|null;
export type Image=Record<Table,Value[][]>;
export type Totals={nodes:number;edges:number;commits:number;threads:number;bookmarks:number};
export class TransferError extends Error {}
function check(value:unknown,code="invalid"):asserts value {if(!value)throw new TransferError(code);}
function present(db:Database,name:string){
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}
const auxiliary=`
  CREATE TABLE IF NOT EXISTS memory_erased_ids (id TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS candidate_review (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, fingerprint TEXT, state TEXT NOT NULL,
    payload TEXT, created_at TEXT NOT NULL, reviewed_at TEXT, node_id TEXT);
  CREATE INDEX IF NOT EXISTS candidate_review_state ON candidate_review(state,created_at,id);
  CREATE TABLE IF NOT EXISTS entity_directory(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS route_feedback(id INTEGER PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,
    intent TEXT NOT NULL,path TEXT NOT NULL,helpful INTEGER NOT NULL CHECK(helpful IN (0,1)));
  CREATE INDEX IF NOT EXISTS route_feedback_intent ON route_feedback(intent,id);
`;

function carriesData(db:Database) {
  return tables.some(name=>present(db,name)&&db.prepare("SELECT 1 FROM "+name+" LIMIT 1").get());
}
export function overview(db:Database){
  const hasThreads=present(db,"studio_threads");
  const count=(name:string)=>Number(db.prepare("SELECT count(*) FROM "+name).pluck().get());
  const threads=Number(db.prepare("SELECT count(*) FROM (SELECT DISTINCT session_id FROM memory_nodes WHERE session_id NOT GLOB 'scoped-task:*'"+
    (hasThreads?" UNION SELECT id FROM studio_threads":"")+")").pluck().get());
  return {nodes:count("memory_nodes"),edges:count("memory_edges"),commits:count("memory_commits"),threads,
    // A scheduled correction carries the bookmark onto both versions. Count
    // only the visible message at preview time, using Studio's validity window.
    bookmarks:present(db,"studio_line_info")?Number(db.prepare(`SELECT count(*) FROM studio_line_info l
      JOIN memory_nodes n ON n.id=l.node WHERE l.saved=1 AND n.invalidated_at IS NULL AND n.archived_at IS NULL
      AND n.is_guardrail=0 AND n.valid_from<=@at AND n.recorded_at<=@at AND (n.valid_to IS NULL OR n.valid_to>@at)`)
      .pluck().get({at:new Date().toISOString()})):0,occupied:carriesData(db)};
}
function checkStore(service:MemoryService){
  const {store}=service,{db}=store;
  check(!store.encryptionKeyPresent&&db.pragma("user_version",{simple:true})===STORAGE_SCHEMA_VERSION,"unsupported");
  check(!db.prepare("SELECT 1 FROM memory_nodes WHERE content LIKE 'cdbe1:%' LIMIT 1").get(),"unsupported");
  if(present(db,"studio_threads"))check(!db.prepare("SELECT 1 FROM studio_threads WHERE title LIKE 'cdbe1:%' LIMIT 1").get(),"unsupported");
  check(!db.prepare("SELECT 1 FROM memory_embedding_security LIMIT 1").get(),"unsupported");
  check(inspectConnection(db).ok);
}

export function captureLibrary(service:MemoryService,limit:number){
  const {db}=service.store;
  return db.transaction(()=>{
    checkStore(service);
    const image={} as Image;
    let bytes=0;
    for(const table of tables){
      const rows:Value[][]=image[table]=[] as Value[][];
      if(!present(db,table))continue;
      const statement=db.prepare("SELECT "+columns[table]+" FROM "+table+
        (table==="memory_erased_ids"?" ORDER BY id":" ORDER BY rowid")).raw();
      for(const data of statement.iterate()){
        const row=data as Value[];
        check(row.every(validCell),"unsupported");
        bytes+=Buffer.byteLength(JSON.stringify(row))+1;
        check(bytes<=limit,"size");
        rows.push(row);
      }
    }
    return {image,bytes};
  })();
}
function validCell(value:unknown){
  return value===null||typeof value==="string"&&!/[\u0000\uD800-\uDFFF]/u.test(value)||
    typeof value==="number"&&Number.isFinite(value)&&Math.abs(value)<=Number.MAX_SAFE_INTEGER;
}

function record(value:unknown):value is Record<string,unknown>{
  return !!value&&typeof value==="object"&&!Array.isArray(value);
}

function validateReviews(db:Database){
  // Erasure leaves an approved receipt with no payload or node. Rollback can
  // also remove a live row, so validate references against the ID ledger.
  check(!db.prepare(`SELECT 1 FROM candidate_review c LEFT JOIN memory_ids i ON i.id=c.node_id
    WHERE c.state NOT IN ('pending','approved','rejected') OR datetime(c.created_at) IS NULL
    OR (c.node_id IS NOT NULL AND i.id IS NULL)
    OR (c.state='pending' AND (c.reviewed_at IS NOT NULL OR c.node_id IS NOT NULL OR c.payload IS NULL OR c.fingerprint IS NULL))
    OR (c.state<>'pending' AND datetime(c.reviewed_at) IS NULL)
    OR (c.state='approved' AND c.payload IS NOT NULL AND c.node_id IS NULL)
    OR (c.state='rejected' AND (c.node_id IS NOT NULL OR c.payload IS NOT NULL))
    OR (c.fingerprint IS NOT NULL AND (length(c.fingerprint)<>64 OR c.fingerprint GLOB '*[^0-9a-f]*')) LIMIT 1`).get());
  const rows=db.prepare("SELECT state,payload FROM candidate_review WHERE payload IS NOT NULL").iterate();
  for(const {state,payload} of rows as Iterable<{state:string;payload:string}>){
    const data=parseUniqueJson(payload);
    check(record(data)&&Array.isArray(data.evidence)&&data.evidence.length<=8);
    for(const item of data.evidence){
      check(record(item)&&typeof item.kind==="string"&&["test","commit","user","runtime"].includes(item.kind)&&
        typeof item.ref==="string"&&item.ref.trim()&&typeof item.at==="string"&&Number.isFinite(Date.parse(item.at)));
    }
    if(state==="pending"){
      check(typeof data.content==="string"&&data.content.trim()&&typeof data.provenance==="string"&&
        data.provenance.trim()&&typeof data.topic==="string");
      // listCandidates merges this payload with the durable review status.
      check(Object.keys(data).every(key=>["content","provenance","topic","evidence","task"].includes(key)));
    }
    if(data.task!==undefined){
      check(record(data.task)&&taskReference(data.task.id,data.task.stage));
      runtimePins(data.task.runtime);
    }
    if(data.approved_digest!==undefined)check(typeof data.approved_digest==="string"&&/^[0-9a-f]{64}$/.test(data.approved_digest));
  }
}

function validateRedirects(db:Database){
  // Historical branches may have several edges but exactly one selected
  // successor per source. Its timestamps describe the original event, even
  // when the destination has since been edited in place.
  check(!db.prepare(`SELECT 1 FROM memory_redirects r
    WHERE datetime(r.effective_at) IS NULL OR datetime(r.recorded_at) IS NULL
    OR NOT EXISTS (SELECT 1 FROM memory_edges e
      WHERE e.from_id=r.from_id AND e.to_id=r.to_id AND e.kind='REPLACED_BY') LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM memory_edges e LEFT JOIN memory_redirects r ON e.from_id=r.from_id
    WHERE e.kind='REPLACED_BY' AND r.from_id IS NULL LIMIT 1`).get());

  // Check every branch once, including cycles outside the selected redirects.
  // Avoid a recursive traversal or a separate graph walk for each edge.
  const outgoing=new Map<string,string[]>(),incoming=new Map<string,number>();
  const edges=db.prepare("SELECT from_id,to_id FROM memory_edges WHERE kind='REPLACED_BY'").raw().iterate();
  for(const [from,to] of edges as Iterable<[string,string]>){
    const next=outgoing.get(from)??[];
    next.push(to);
    outgoing.set(from,next);
    incoming.set(to,(incoming.get(to)??0)+1);
  }
  const roots=[...outgoing.keys()].filter(id=>!incoming.has(id));
  for(const from of roots){
    for(const to of outgoing.get(from)??[]){
      const count=incoming.get(to)!-1;
      if(count)incoming.set(to,count);
      else{incoming.delete(to);roots.push(to);}
    }
  }
  check(incoming.size===0);
}

function validateView(db:Database){
  check(!db.prepare(`SELECT 1 FROM studio_threads WHERE typeof(id)<>'text' OR length(id)>256 OR id GLOB 'scoped-task:*'
    OR id GLOB ('*['||char(1)||'-'||char(31)||']*') OR (id<>'' AND trim(id)='')
    OR typeof(title)<>'text' OR pinned NOT IN (0,1) OR state NOT IN ('archive','trash','inbox') OR version<0
    OR typeof(version)<>'integer' OR datetime(created) IS NULL LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM studio_line_info l LEFT JOIN memory_ids i ON i.id=l.node
    WHERE l.saved NOT IN (0,1) OR i.id IS NULL OR length(l.author) NOT BETWEEN 1 AND 64 LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM studio_entry e LEFT JOIN memory_ids i ON i.id=e.node
    LEFT JOIN memory_ids a ON a.id=e.anchor LEFT JOIN memory_ids p ON p.id=e.previous
    LEFT JOIN memory_nodes row ON row.id=e.node
    LEFT JOIN memory_nodes prior ON prior.id=e.previous
    LEFT JOIN memory_nodes root ON root.id=e.anchor
    LEFT JOIN studio_entry before ON before.node=e.previous
    WHERE i.id IS NULL OR (e.anchor IS NULL)<>(e.previous IS NULL)
    OR (e.origin IS NULL)<>(e.copied_at IS NULL)
    OR (e.previous IS NOT NULL AND (p.id IS NULL OR a.id IS NULL
      OR row.session_id<>prior.session_id OR row.session_id<>root.session_id
      OR row.is_guardrail=1 OR prior.is_guardrail=1 OR root.is_guardrail=1
      OR (row.id IS NOT NULL AND prior.id IS NOT NULL AND
        (coalesce(before.anchor,e.previous)<>e.anchor OR NOT EXISTS(
          SELECT 1 FROM memory_edges r WHERE r.from_id=e.previous AND r.to_id=e.node AND r.kind='REPLACED_BY'
        )))))
    OR e.previous=e.node OR e.anchor=e.node
    OR (e.display_at IS NOT NULL AND datetime(e.display_at) IS NULL)
    OR (e.origin IS NOT NULL AND (length(e.origin)<>64 OR e.origin GLOB '*[^0-9a-f]*'))
    OR (e.copied_at IS NOT NULL AND datetime(e.copied_at) IS NULL) LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM studio_sources s LEFT JOIN memory_ids m ON m.id=s.node
    WHERE m.id IS NULL OR typeof(s.revision)<>'integer' OR s.revision<0
    OR length(s.token)<>64 OR s.token GLOB '*[^0-9a-f]*' LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM studio_paused p WHERE length(id) NOT BETWEEN 1 AND 256 OR id GLOB 'scoped-task:*'
    OR typeof(id)<>'text' OR datetime(paused_at) IS NULL
    OR NOT EXISTS (SELECT 1 FROM studio_threads t WHERE t.id=p.id) LIMIT 1`).get());
  check(!db.prepare(`SELECT 1 FROM studio_imports i LEFT JOIN studio_paused p ON p.id=i.id LEFT JOIN studio_threads t ON t.id=i.id
    WHERE t.id IS NULL OR p.id IS NULL OR i.next<1 OR i.parts<=i.next OR i.parts>i.total OR i.total>50000
    OR typeof(i.next)<>'integer' OR typeof(i.parts)<>'integer' OR typeof(i.total)<>'integer'
    OR length(i.digest)<>64 OR i.digest GLOB '*[^0-9a-f]*' OR length(i.request)<>36 LIMIT 1`).get());
  const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  for(const row of db.prepare("SELECT id,request FROM studio_imports").iterate() as Iterable<{id:string;request:string}>)
    check(uuid.test(row.id)&&uuid.test(row.request));
  // Zero is the documented created_commit for facts imported without history.
  check(!db.prepare(`SELECT 1 FROM memory_nodes n LEFT JOIN memory_commits c ON c.id=n.created_commit
    WHERE (n.created_commit<>0 AND c.id IS NULL) OR n.is_guardrail NOT IN (0,1)
    OR n.source_authority NOT IN ('USER_STATED','AI_INFERRED')
    OR datetime(n.recorded_at) IS NULL OR datetime(n.valid_from) IS NULL
    OR (n.valid_to IS NOT NULL AND datetime(n.valid_to) IS NULL)
    OR (n.invalidated_at IS NOT NULL AND datetime(n.invalidated_at) IS NULL) LIMIT 1`).get());
  check(!db.prepare("SELECT 1 FROM memory_erased_ids e LEFT JOIN memory_ids i ON i.id=e.id WHERE i.id IS NULL LIMIT 1").get());
  check(!db.prepare("SELECT 1 FROM entity_directory WHERE json_valid(payload)=0 LIMIT 1").get());
  validateReviews(db);
  validateRedirects(db);
}

/** Write only to an empty destination. The check is under the same SQLite
 * writer lock as the final insert and integrity checks, including on retry. */
export function restoreLibrary(service:MemoryService,image:Image,options:{refresh?:boolean}={}){
  const {store}=service,{db}=store;
  check(image&&typeof image==="object"&&Object.keys(image).every(k=>Object.hasOwn(columns,k)));
  const result=db.transaction(()=>{
    check(!db.readonly&&!store.encryptionKeyPresent,"unsupported");
    check(!carriesData(db),"occupied");
    db.exec(STUDIO_SCHEMA+auxiliary);
    for(const table of tables){
      // 2.0 and 2.1 predate these optional Studio metadata tables.
      if(!Object.hasOwn(image,table)&&["studio_entry","studio_paused","studio_imports","studio_sources"].includes(table))continue;
      const rows=image[table],fields=columns[table].split(",");
      check(Array.isArray(rows));
      const statement=db.prepare("INSERT INTO "+table+" ("+columns[table]+") VALUES ("+fields.map(()=>"?").join(",")+")");
      for(const row of rows){
        // Every table starts with its primary key. SQLite may otherwise
        // synthesize an integer ID or accept NULL in a text primary key.
        check(Array.isArray(row)&&row.length===fields.length&&row[0]!==null&&row.every(validCell));
        statement.run(...row);
      }
    }
    check(Number(db.prepare("SELECT count(*) FROM memory_ids").pluck().get())===image.memory_ids.length);
    validateView(db);
    const {revision}=readEntities(service);
    check(Number.isSafeInteger(revision)&&revision>=0);
    store.reindex();
    checkStore(service);
    parseExport(service.exportStore());
    return overview(db);
  }).immediate();
  if(options.refresh!==false)service.refresh();
  return result;
}

/** Exercise the same SQL and validation in memory before publishing anything. */
export function rehearseLibrary(image:Image){
  const service=new MemoryService({dbPath:":memory:",fileKey:null,persistGraph:false});
  try{return restoreLibrary(service,image);}finally{service.close();}
}
