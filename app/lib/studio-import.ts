import type {MemoryService} from "../../src/storage/service";
import {WriteRequestKeyConflict} from "../../src/storage/operation-errors";
import {type Line,type PendingImport} from "../studio/model";
import {StudioError} from "./studio-revisions";

type Input=Record<string,unknown>;
function check(value:unknown):asserts value {
  if(!value)throw new StudioError("conflict",409);
}
/** Persist only selected, screened messages. During an interrupted import the
 * partial thread is legible to its owner but excluded from Agent retrieval.
 * Each request commits its rows and its cursor as a single write. */
export function importBatch(service:MemoryService,body:Input,now:string,id:string,
  title:string,oldTitle:string|null,canEdit:boolean,encode:(value:string)=>string){
  const {db}=service.store;
  const request=String(body.request),part=Number(body.part),parts=Number(body.parts);
  const digest=String(body.digest),total=Number(body.total),lines=body.lines as Line[];
  const prefix="batch:"+request+":"+part+":";
  const forwarded=lines[0].origin!==undefined;
  check(lines.every(line=>(line.origin!==undefined)===forwarded));
  const pending=db.prepare("SELECT * FROM studio_imports WHERE id=?").get(id) as PendingImport|undefined;
  const count=Number(db.prepare("SELECT COUNT(*) FROM memory_write_requests WHERE request_id GLOB ?").pluck().get(prefix+"*"));
  if(pending)check(pending.request===request&&pending.parts===parts&&pending.total===total&&pending.digest===digest);
  if(count){
    check(count===lines.length&&oldTitle===title&&(!pending||part<pending.next));
  }else if(!part){
    check(oldTitle===null&&!pending&&!db.prepare("SELECT 1 FROM memory_nodes WHERE session_id=? LIMIT 1").get(id));
    check(!db.prepare("SELECT 1 FROM memory_write_requests WHERE request_id GLOB ? LIMIT 1").get("batch:"+request+":*"));
    db.prepare("INSERT INTO studio_threads(id,title,created) VALUES(?,?,?)").run(id,encode(title),now);
    if(parts>1){
      db.prepare("INSERT INTO studio_paused(id,paused_at) VALUES(?,?)").run(id,now);
      db.prepare("INSERT INTO studio_imports(id,request,next,parts,total,digest) VALUES(?,?,1,?,?,?)").run(id,request,parts,total,digest);
      service.refresh();
    }
  }else{
    check(pending&&part===pending.next&&oldTitle===title&&canEdit);
    const previous=db.prepare(`SELECT e.origin FROM memory_nodes m LEFT JOIN studio_entry e ON e.node=m.id
      WHERE m.session_id=? ORDER BY m.rowid LIMIT 1`).get(id) as {origin:string|null}|undefined;
    check(previous&&(previous.origin!==null)===forwarded);
    db.prepare("UPDATE studio_imports SET next=next+1 WHERE id=?").run(id);
  }
  const insert=db.prepare("INSERT INTO studio_line_info(node,author,saved) VALUES(?,?,?)");
  const addDetail=db.prepare("INSERT INTO studio_entry(node,display_at,origin,copied_at) VALUES(?,?,?,?)");
  const existing=db.prepare(`SELECT l.author,l.saved,e.display_at,e.origin FROM studio_line_info l
    LEFT JOIN studio_entry e ON e.node=l.node WHERE l.node=?`);
  for(const [i,line] of lines.entries()){
    try{
      const result=service.upsert({content:line.text,session_id:id,source:"AI_INFERRED",request_id:prefix+i});
      const saved=Number(line.saved??false),date=line.at??null,origin=line.origin??null;
      if(count){
        const prior=existing.get(result.node.id) as {author:string;saved:number;display_at:string|null;origin:string|null}|undefined;
        check(result.replayed&&prior&&prior.author===line.author&&prior.saved===saved&&prior.display_at===date&&prior.origin===origin);
      }else{
        check(!result.replayed);
        insert.run(result.node.id,line.author,saved);
        if(date||origin)addDetail.run(result.node.id,date,origin,origin?now:null);
      }
    }catch(e){
      if(e instanceof WriteRequestKeyConflict)throw new StudioError("conflict",409);
      throw e;
    }
  }
  if(!count){
    const written=Number(db.prepare("SELECT count(*) FROM memory_write_requests WHERE request_id GLOB ?").pluck().get("batch:"+request+":*"));
    const last=part+1===parts;
    check(last?written===total:written<total);
    if(last&&parts>1){
      db.prepare("DELETE FROM studio_imports WHERE id=?").run(id);
      db.prepare("DELETE FROM studio_paused WHERE id=?").run(id);
      service.refresh();
    }
  }
  return {id,next:part+1,replayed:!!count};
}
