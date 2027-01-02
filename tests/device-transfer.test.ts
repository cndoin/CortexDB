import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {existsSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {MemoryService} from "../src/storage/service.js";
import {readEntities,saveEntities} from "../src/storage/entity-directory.js";
import {listCandidates,reviewCandidate,submitCandidate,taskHistory} from "../src/storage/candidate-review.js";
import {eraseFacts} from "../src/storage/erase.js";
import {inspectDatabase} from "../src/storage/maintenance.js";
import {captureLibrary,rehearseLibrary,restoreLibrary} from "../src/storage/device-transfer.js";
import {runStudio} from "../app/lib/studio-library.js";
import {workspaceId} from "../app/lib/studio-request.js";
import {handleTransfer} from "../app/lib/studio-transfer.js";
import {openTransfer,protectTransfer} from "../app/studio/device-file.js";
import {examples} from "../app/studio/spaces.js";

const isolated=()=>new MemoryService({dbPath:":memory:"});
function fill(service:MemoryService){
  const id=randomUUID(),request=randomUUID();
  runStudio(service,{action:"start",title:"迁移 🏝",id,request,lines:[{author:"me",text:"visible note"},{author:"codex",text:"design choice"}]});
  const note={content:"original decision",session_id:id,request_id:"stable"};
  const original=service.upsert(note).node.id;
  const current=service.upsert({content:"updated decision",session_id:id,replaces:[original],request_id:"fix"}).node.id;
  runStudio(service,{action:"save",id,node:current,saved:true});
  runStudio(service,{action:"edit",id,state:"archive",version:0,pinned:true});
  return {id,original,current,note};
}
test("device transfer preserves history, idempotent writes, bookmarks, authors and archived threads",()=>{
  const src=isolated(),dst=isolated();
  try{
    const {id,original,note}=fill(src);
    const {image}=captureLibrary(src,1024*1024);
    assert.equal(rehearseLibrary(image).nodes,4);
    restoreLibrary(dst,image);
    for(const action of ["read","list"])assert.deepEqual(runStudio(dst,{action,id}),runStudio(src,{action,id}));
    assert.deepEqual(captureLibrary(dst,1024*1024).image,image);
    assert.equal(dst.upsert(note).node.id,original);
    assert.throws(()=>restoreLibrary(dst,image),/occupied/);
    assert.throws(()=>captureLibrary(src,128),/size/);
  }finally{src.close();dst.close();}
});
test("an empty alias directory remains usable and existing aliases round-trip",()=>{
  const src=isolated(),dst=isolated(),next=isolated();
  try{
    fill(src);
    restoreLibrary(dst,captureLibrary(src,1024*1024).image);
    assert.deepEqual(readEntities(dst),{revision:0,entities:[]});
    const saved=saveEntities(dst,{revision:0,entities:[{id:"alpha",aliases:["Cortex","项目"]}]});
    restoreLibrary(next,captureLibrary(dst,1024*1024).image);
    assert.deepEqual(readEntities(next),saved);
  }finally{src.close();dst.close();next.close();}
});
test("malformed edges, metadata, encryption markers and missing ledger entries roll back the entire library",()=>{
  const src=isolated(),dst=isolated();
  try{
    fill(src);
    const {image}=captureLibrary(src,1024*1024);
    for(const corrupt of [
      {...image,commit_ops:[...image.commit_ops,[12345,200000,5,"noop","node","x",null,null]]},
      {...image,memory_ids:[]},
      {...image,memory_ids:[...image.memory_ids,[null]]},
      {...image,memory_commits:[],commit_ops:[],memory_write_requests:[]},
      {...image,studio_line_info:[["unknown","me",1]]},
      {...image,memory_nodes:image.memory_nodes.map(r=>[...r.slice(0,6),"unknown",...r.slice(7)])},
      {...image,entity_directory:[[1,1,"{}"]]},
      {...image,studio_threads:[["id","title",0,"wrong",0,"2026-06-01"]]},
      {...image,studio_threads:[["id","cdbe1:invalid",0,"trash",0,"2026-06-01"]]},
      {...image,memory_nodes:image.memory_nodes.map(r=>[r[0],"cdbe1:fake",...r.slice(2)])},
    ]){
      assert.throws(()=>restoreLibrary(dst,corrupt));
      assert.equal(dst.stats().nodes,0);
    }
    restoreLibrary(dst,image);
  }finally{src.close();dst.close();}
});
test("device transfers retain historical branches and reject missing, inconsistent or cyclic replacements",()=>{
  const src=isolated(),dst=isolated(),portable=isolated();
  try{
    const {original,current}=fill(src);
    const earlier="2020-01-01T00:00:00.000Z";
    const side=src.upsert({content:"Historical correction",valid_from:earlier,replaces:[original]}).node.id;
    const {image}=captureLibrary(src,1024*1024);
    assert.equal(image.memory_redirects.length,1);
    assert.equal(image.memory_edges.length,2);
    const selected=image.memory_redirects[0];
    assert.equal(selected[1],current);
    for(const corrupt of [
      {...image,memory_redirects:[]},
      {...image,memory_edges:[]},
      {...image,memory_redirects:[[original,current,"bad",selected[3]]]},
      {...image,memory_redirects:[[original,original,...selected.slice(2)]]},
      // The selected path ends at current. Only the historical branch cycles.
      {...image,memory_edges:[...image.memory_edges,[99,side,original,"REPLACED_BY",2,0]],
        memory_redirects:[...image.memory_redirects,[side,original,earlier,earlier]]},
    ]){
      assert.throws(()=>restoreLibrary(dst,corrupt));
      assert.equal(dst.stats().nodes,0);
    }
    restoreLibrary(dst,image);
    assert.equal(dst.redirects.resolve(original).resolved,current);
    assert.deepEqual(captureLibrary(dst,1024*1024).image,image);
    // Legacy JSON import uses created_commit=0 and has no local commit chain.
    portable.importStore(src.exportStore());
    assert.equal(rehearseLibrary(captureLibrary(portable,1024*1024).image).nodes,5);
  }finally{src.close();dst.close();portable.close();}
});

test("pending reviews, approved task receipts, rejections and erasures remain usable after device transfer",()=>{
  const src=isolated(),dst=isolated(),now=Date.now();
  try{
    src.pinClock(now);
    const task_id=randomUUID();
    const submit=()=>submitCandidate(src,{request_id:randomUUID(),content:"The parser accepts multiline text.",
      task_id,task_stage:"verification",runtime:{engine:"node"},evidence:[{kind:"test",ref:"parser.spec.ts"}]},now);
    const pending=submit(),approved=submit(),rejected=submit(),erased=submit();
    reviewCandidate(src,approved.id,"approve",{},now);
    reviewCandidate(src,rejected.id,"reject",{},now);
    const removed=reviewCandidate(src,erased.id,"approve",{},now);
    eraseFacts(src.store.db,[{id:removed.node_id!}]);
    const {image}=captureLibrary(src,1024*1024);
    const row=image.candidate_review.find(r=>r[0]===pending.id)!;
    const payload=JSON.parse(String(row[4]));
    for(const invalid of ["not json",null,"{}",JSON.stringify({...payload,task:{stage:"not a stage"}}),
      JSON.stringify({...payload,evidence:[null]}),JSON.stringify({...payload,state:"approved"})]){
      assert.throws(()=>restoreLibrary(dst,{...image,candidate_review:[[...row.slice(0,4),invalid,...row.slice(5)]]}));
      assert.equal(dst.stats().nodes,0);
    }
    const stamp=new Date(now).toISOString();
    assert.throws(()=>restoreLibrary(dst,{...image,candidate_review:[
      [...row.slice(0,3),"approved",JSON.stringify({evidence:[]}),stamp,stamp,"unknown"],
    ]}));
    restoreLibrary(dst,image);
    for(const state of ["pending","approved","rejected"] as const)
      assert.deepEqual(listCandidates(dst,state,"",10),listCandidates(src,state,"",10));
    const history=taskHistory(dst,{task_id,runtime:{engine:"node"}},now);
    assert.equal(history.entries.length,1);
    assert.equal(history.entries[0].stage,"verification");
    assert.equal(reviewCandidate(dst,pending.id,"approve",{},now).state,"approved");
    assert.throws(()=>dst.upsert({id:removed.node_id!,content:"Erased"}),/allocated/);
  }finally{src.close();dst.close();}
});
test("portable file authenticates all contents and uses fresh salts",async()=>{
  const pass="local test password";
  const content=new TextEncoder().encode("not readable as text");
  const seal=async()=> (await protectTransfer(content.buffer,pass)).arrayBuffer();
  const file=await seal();
  assert.ok(!Buffer.from(file).includes(content));
  assert.notDeepEqual(file,await seal());
  assert.deepEqual(new Uint8Array(await openTransfer(file,pass)),content);
  await assert.rejects(()=>openTransfer(file,"not the password"),/password/);
  new Uint8Array(file)[file.byteLength-1]^=1;
  await assert.rejects(()=>openTransfer(file,pass),/password/);
  await assert.rejects(()=>openTransfer(file.slice(0,8),pass),/invalid/);
});

const base="http://127.0.0.1:3333";
function call(action:string,body:object|ArrayBuffer={},headers:Record<string,string>={}){
  const binary=body instanceof ArrayBuffer;
  return handleTransfer(new Request(base+"/studio/transfer",{method:"POST",body:binary?body:JSON.stringify(body),headers:{
    "x-cortex-action":action,"content-type":binary?"application/octet-stream":"application/json",origin:base,host:"127.0.0.1:3333",...headers}}));
}
test("two-device transfer previews without writes, binds receipts, preserves competing writes and restores groups independently",async()=>{
  const root=mkdtempSync(join(tmpdir(),"studio transfer 中文 "));
  const old=process.env;
  const at=(name:string)=>{
    const home=join(root,name),path=join(home,"current.db");
    process.env={...Object.fromEntries(Object.entries(old).filter(([k])=>!k.startsWith("CORTEXDB_"))),
      NODE_ENV:"test",CORTEXDB_PATH:path,CORTEXDB_STUDIO_SAMPLE_HOME:home};
    return {path,shared:join(home,".cortexdb","shared","atelier","memory.db"),private:join(home,".cortexdb","agents","codex","memory.db")};
  };
  try{
    const source=at("source");
    for(const dbPath of Object.values(source)){
      const s=new MemoryService({dbPath});fill(s);s.close();
    }
    const ids=["current","shared:atelier","agents:codex"];
    assert.equal((await call("export",{ids:["shared:../../other"],spaces:[]})).status,400);
    assert.equal((await call("inventory",{}, {origin:"https://example.org"})).status,403);
    assert.equal((await (await call("inventory")).json()).libraries.length,3);
    const upload=await call("export",{ids,spaces:examples});
    assert.equal(upload.status,200);
    const bytes=await upload.arrayBuffer();
    const target=at("target");
    const preview=await (await call("preview",bytes)).json();
    assert.equal(preview.libraries.length,3);
    assert.equal(preview.spaces.length,1);
    for(const file of Object.values(target))assert.ok(!existsSync(file));
    const headers={"x-cortex-preview":preview.receipt,"x-cortex-libraries":ids.join(",")};
    assert.equal((await call("restore",bytes.slice(0,-1),headers)).status,409);
    const other=new MemoryService({dbPath:target.path});other.upsert({content:"new on the other device"});other.close();
    const response=await (await call("restore",bytes,headers)).json();
    assert.deepEqual(response.failed,["current"]);
    assert.deepEqual(response.restored,ids.slice(1));
    assert.equal((await call("restore",bytes,headers)).status,409);
    for(const dbPath of Object.values(target)){
      assert.ok(inspectDatabase(dbPath).ok);
      const s=new MemoryService({dbPath});assert.equal(s.stats().nodes,dbPath===target.path?1:4);s.close();
    }
    const conflicts=await (await call("preview",bytes)).json();
    assert.ok(conflicts.libraries.every((row:{occupied:boolean})=>row.occupied));
    delete process.env.CORTEXDB_STUDIO_SAMPLE_HOME;
    assert.equal((await call("preview",bytes)).status,403);
    assert.equal((await call("inventory",{}, {authorization:"Bearer bad"})).status,403);
    assert.equal((await (await call("inventory")).json()).libraries.length,1);
  }finally{process.env=old;rmSync(root,{recursive:true,force:true,maxRetries:8});}
});

test("new destinations, interruption receipts and retry preview are scoped to the selected libraries",async()=>{
  const root=mkdtempSync(join(tmpdir(),"transfer-rename-"));
  const prior=process.env;
  const device=(name:string)=>{
    const home=join(root,name),current=join(home,"current.db");
    process.env={...Object.fromEntries(Object.entries(prior).filter(([key])=>!key.startsWith("CORTEXDB_"))),
      NODE_ENV:"test",CORTEXDB_PATH:current,CORTEXDB_STUDIO_SAMPLE_HOME:home};
    const db=(kind:string,id:string)=>join(home,".cortexdb",kind,id,"memory.db");
    return {current,db};
  };
  const write=(dbPath:string,content:string)=>{
    const s=new MemoryService({dbPath});
    try{s.upsert({content});}finally{s.close();}
  };
  const read=(dbPath:string)=>{
    const s=new MemoryService({dbPath,readonly:true});
    try{return s.timeline().map(node=>node.content);}finally{s.close();}
  };
  try{
    const source=device("source");
    write(source.current,"private");
    write(source.db("shared","atelier"),"creative");
    write(source.db("agents","codex"),"codex private");
    const ids=["current","shared:atelier","agents:codex"];
    const bytes=await (await call("export",{ids,spaces:examples})).arrayBuffer();
    const oldTab={"X-Cortex-Workspace":workspaceId()};
    const target=device("target");
    assert.equal((await call("inventory",{},oldTab)).status,409);
    assert.equal((await call("preview",bytes,oldTab)).status,409);
    assert.equal((await call("export",{ids,spaces:examples},oldTab)).status,409);
    assert.equal((await call("inventory",{},{"X-Cortex-Workspace":workspaceId()})).status,200);
    write(target.current,"keep private");
    write(target.db("shared","atelier"),"keep existing");
    const orig=await (await call("preview",bytes)).json();
    assert.deepEqual(orig.libraries.map((record:{occupied:boolean})=>record.occupied),[true,true,false]);
    const changes="x-cortex-destinations",selected="x-cortex-libraries",key="x-cortex-preview";
    for(const change of ["current=../other","current=con","current=abc,agents:codex=abc","current=old,current=second",
      "current=agents:codex","shared:other=one","current=toolong12345678901","shared:atelier=atelier"]){
      assert.equal((await call("preview",bytes,{[changes]:change})).status,400);
    }
    const rename="current=my-backup,shared:atelier=atelier-v2";
    const plan=await (await call("preview",bytes,{[changes]:rename})).json();
    assert.deepEqual(plan.libraries.map((record:{target:string})=>record.target),["restored:my-backup","shared:atelier-v2","agents:codex"]);
    assert.equal(plan.spaces[0].name,"atelier-v2");
    assert.match(plan.spaces[0].label,/atelier-v2/);
    assert.deepEqual(plan.spaces[0].people,examples[0].people);
    assert.ok(!existsSync(target.db("restored","my-backup")));
    assert.ok(!existsSync(target.db("shared","atelier-v2")));
    const headers={[key]:plan.receipt,[changes]:rename,[selected]:ids.join(",")};
    assert.equal((await call("status",{},{[key]:plan.receipt})).status,409);
    assert.equal((await call("restore",bytes,{...headers,...oldTab})).status,409);
    assert.equal((await call("restore",bytes,{...headers,[changes]:"current=wrong"})).status,409);
    assert.equal((await call("restore",bytes,{...headers,[selected]:ids.join(",")+",shared:unseen"})).status,409);
    const raced=target.db("agents","codex");
    write(raced,"created after preview");
    const commit=await (await call("restore",bytes,headers)).json();
    assert.deepEqual(commit.restored,ids.slice(0,2));
    assert.deepEqual(commit.failed,["agents:codex"]);
    assert.equal(commit.issues["agents:codex"],"occupied");
    assert.equal((await call("restore",bytes,headers)).status,409);
    const status=await (await call("status",{},{[key]:plan.receipt})).json();
    assert.deepEqual(status.restored,commit.restored);
    assert.deepEqual(status.failed,commit.failed);
    assert.ok(!JSON.stringify(status).includes("creative"));
    assert.ok(!status.spaces);
    const retry={[selected]:"agents:codex",[changes]:"agents:codex=codex-old"};
    const second=await (await call("preview",bytes,retry)).json();
    assert.deepEqual(second.libraries.map((x:{id:string})=>x.id),["agents:codex"]);
    assert.equal((await call("restore",bytes,{...retry,[key]:second.receipt,[selected]:"current"})).status,409);
    const success=await (await call("restore",bytes,{...retry,[key]:second.receipt})).json();
    assert.deepEqual(success.restored,["agents:codex"]);
    assert.equal(success.destinations["agents:codex"],"restored:codex-old");
    assert.deepEqual(read(target.db("restored","my-backup")),["private"]);
    assert.deepEqual(read(target.db("restored","codex-old")),["codex private"]);
    assert.deepEqual(read(target.db("shared","atelier-v2")),["creative"]);
    assert.deepEqual(read(target.current),["keep private"]);
    assert.deepEqual(read(target.db("shared","atelier")),["keep existing"]);
    assert.deepEqual(read(raced),["created after preview"]);
    assert.ok(!existsSync(target.db("shared","my-backup")));
    assert.equal((await (await call("inventory")).json()).libraries.length,6);
    const restoredFile=await call("export",{ids:["restored:my-backup"],spaces:[]});
    assert.equal(restoredFile.status,200);
    device("unrelated");
    assert.equal((await call("status",{},{[key]:plan.receipt})).status,409);
    delete process.env.CORTEXDB_STUDIO_SAMPLE_HOME;
    assert.equal((await call("preview",await restoredFile.arrayBuffer())).status,403);
    const only=await (await call("export",{ids:["current"],spaces:[]})).json();
    assert.equal(only.error,"missing");
    process.env.CORTEXDB_PATH=source.current;
    const plain=await (await call("export",{ids:["current"],spaces:[]})).arrayBuffer();
    assert.equal((await call("preview",plain,{[changes]:"current=local"})).status,403);
  }finally{process.env=prior;rmSync(root,{recursive:true,force:true,maxRetries:8});}
});

test("legacy files open without optional Studio data and broken origin metadata rolls back atomically",()=>{
  const source=isolated(),destination=isolated();
  try{
    const {id,original,current}=fill(source);
    const {image}=captureLibrary(source,1_000_000);
    const at="2026-01-02T12:00:00.000Z";
    const metadata={...image,studio_entry:[[current,original,original,at,null,null]]};
    assert.equal(rehearseLibrary(metadata).nodes,4);
    for(const change of [
      {studio_entry:[[current,"unallocated",original,at,null,null]]},
      {studio_entry:[[current,original,original,at,"a".repeat(64),null]]},
      {studio_entry:[[current,original,original,at,null,at]]},
      {studio_entry:[[current,original,"unallocated",at,null,null]]},
      {studio_entry:[[current,current,original,at,null,null]]},
      {studio_entry:[[current,original,original,at,"not-a-reference",at]]},
      {studio_paused:[["unknown",at]]},
      {studio_paused:[[id,at]],studio_imports:[[id,"?".repeat(36),1,2,251,"a".repeat(64)]]},
      {studio_sources:[["bad-ref",original,1]]},
    ]){
      assert.throws(()=>restoreLibrary(destination,{...metadata,...change}));
      assert.equal(destination.stats().nodes,0);
    }
    const {studio_entry,studio_paused,studio_imports,studio_sources,...legacy}=image;
    restoreLibrary(destination,legacy as typeof image);
    assert.deepEqual(captureLibrary(destination,1_000_000).image,image);
  }finally{source.close();destination.close();}
});

test("an interrupted restoration at the SQLite page limit rolls back and can be retried",()=>{
  const root=mkdtempSync(join(tmpdir(),"transfer-capacity-"));
  const source=isolated(),destination=new MemoryService({dbPath:join(root,"limited.db")});
  try{
    fill(source);
    source.bulkLoad(Array.from({length:44},(_,i)=>({id:"fixture-"+i,content:"Long note "+i+" "+"x".repeat(4096),valid_from:"2024-02-02T02:02:00.000Z"})));
    const {image}=captureLibrary(source,2_000_000);
    const db=destination.store.db;
    const before=Number(db.pragma("page_count",{simple:true}));
    const normal=Number(db.pragma("max_page_count",{simple:true}));
    db.pragma("max_page_count="+(before+4));
    assert.throws(()=>restoreLibrary(destination,image),{code:"SQLITE_FULL"});
    assert.equal(db.inTransaction,false);
    assert.equal(destination.stats().nodes,0);
    assert.equal(destination.stats().commits,0);
    assert.equal(db.pragma("quick_check",{simple:true}),"ok");
    db.pragma("max_page_count="+normal);
    assert.equal(restoreLibrary(destination,image).nodes,48);
    assert.deepEqual(captureLibrary(destination,2_000_000).image,image);
  }finally{source.close();destination.close();rmSync(root,{recursive:true,force:true,maxRetries:8});}
});

test("scheduled corrections retain their clock and count one visible bookmark in the migration preview",()=>{
  const s=isolated(),copy=isolated();
  try{
    s.pinClock(Date.now()-5000);
    const {id,current}=fill(s);
    const effective="2099-01-01T00:00:00.000Z";
    const revision=runStudio(s,{action:"correct",id,node:current,original:"updated decision",content:"next decision",effective}) as {id:string};
    const {image}=captureLibrary(s,1_000_000);
    assert.equal(rehearseLibrary(image).bookmarks,1);
    assert.equal(restoreLibrary(copy,image).bookmarks,1);
    const active=runStudio(copy,{action:"read",id}) as {messages:{id:string;saved:boolean;until:string}[]};
    assert.equal(active.messages.find(m=>m.id===current)?.until,effective);
    assert.equal(active.messages.filter(m=>m.saved).length,1);
    assert.equal(copy.store.getNode(revision.id)?.valid_from,effective);
  }finally{s.close();copy.close();}
});
