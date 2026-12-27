import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { eraseFacts } from "../src/storage/erase.js";

function fixture(run:(a:MemoryService,b:MemoryService,c:MemoryService)=>void) {
  const root=mkdtempSync(join(tmpdir(),"cortex-redirect-lifecycle-"));
  const dbPath=join(root,"shared.db");
  const agents=[0,1,2].map(()=>new MemoryService({dbPath}));
  try { run(agents[0]!,agents[1]!,agents[2]!); }
  finally { for(const agent of agents)agent.close();rmSync(root,{recursive:true,force:true}); }
}
const graph = (m:MemoryService) => m.store.db.prepare("SELECT from_id,to_id FROM memory_edges WHERE kind='REPLACED_BY' ORDER BY from_id,to_id").all();
const redirects = (m:MemoryService) => m.store.db.prepare("SELECT from_id,to_id FROM memory_redirects ORDER BY from_id,to_id").all();
const ledger = (m:MemoryService) => m.store.db.prepare("SELECT id,reverted FROM memory_commits ORDER BY id").all();

test("two independently warmed connections cannot accept opposing REPLACED_BY writes or leak a failed commit",()=>fixture((a,b,c)=>{
  for(const id of ["a","b","w1","w2","w3","w4"])c.upsert({id,content:"synthetic "+id});
  a.recordCausal("w1","w2","REPLACED_BY");
  b.recordCausal("w3","w4","REPLACED_BY");
  assert.equal(a.redirects.current("a"),"a");
  assert.equal(b.redirects.current("b"),"b");
  // SQLite serializes these immediate write transactions; this is the order
  // of the two independently submitted cross-process requests in the repro.
  a.recordCausal("a","b","REPLACED_BY");
  const before=ledger(c);
  assert.throws(()=>b.recordCausal("b","a","REPLACED_BY"),/cycle/);
  assert.deepEqual(ledger(c),before);
  assert.deepEqual(graph(c),redirects(c));
  assert.equal(b.redirects.current("a"),"b");
  assert.equal(c.redirects.current("b"),"b");
  for(const service of [a,b,c])assert.equal(service.redirects.verify().ok,true);
}));

test("edge-only rollback removes the persistent redirect and refreshes another connection's cached path",()=>fixture((a,b,c)=>{
  a.upsert({id:"a",content:"synthetic old"});b.upsert({id:"b",content:"synthetic new"});
  const edge=a.recordCausal("a","b","REPLACED_BY");
  assert.equal(c.redirects.current("a"),"b");
  assert.equal(c.redirects.resolve("a").cached,true);
  assert.deepEqual(b.rollback(edge.commit.id),{undone:1,ops:1});
  assert.deepEqual(graph(c),[]);
  assert.deepEqual(redirects(c),[]);
  assert.equal(c.redirects.current("a"),"a");
  assert.equal(c.redirects.verify().ok,true);
}));

test("nested write links create matching redirects; a later cyclic link rolls back node, edge and keyed receipt",()=>fixture((a,b,c)=>{
  a.upsert({id:"b",content:"synthetic target"});
  const good=a.upsert({id:"a",content:"synthetic origin",links:[{to:"b",kind:"REPLACED_BY"}],request_id:"good"});
  assert.equal(c.redirects.current("a"),"b");
  assert.deepEqual(graph(c),redirects(c));
  const before=ledger(c);
  assert.throws(()=>b.upsert({id:"c",content:"synthetic bad",links:[{to:"a",kind:"REPLACED_BY"},{to:"c",kind:"REPLACED_BY"}],request_id:"bad"}),/cycle/);
  assert.deepEqual(ledger(c),before);
  assert.equal(c.store.getNode("c"),undefined);
  assert.equal(c.store.writeRequest("bad"),undefined);
  assert.deepEqual(graph(c),redirects(c));
  assert.equal(b.redirects.current("c"),"c");
  assert.deepEqual(c.upsert({id:"a",content:"synthetic origin",links:[{to:"b",kind:"REPLACED_BY"}],request_id:"good"}),good);
}));

test("imported replacement edges are indexed; importing a cycle is atomic and erased IDs cannot reappear",()=>fixture((a,b,c)=>{
  a.upsert({id:"first",content:"synthetic first"});
  a.upsert({id:"later",content:"synthetic later"});
  const original=a.exportStore();
  const selected={...original,nodes:[],edges:[{from:"first",to:"later",kind:"REPLACED_BY" as const,weight:1,coactivation_count:0}]};
  b.importStore(selected);
  assert.deepEqual(graph(c),redirects(c));
  assert.equal(c.redirects.current("first"),"later");
  const before=ledger(c);
  eraseFacts(a.store.db,[{id:"later"}],{now:Date.now()});
  const afterErase=ledger(c);
  assert.deepEqual(afterErase,before);
  assert.equal(c.redirects.current("first"),"first");
  b.importStore({...original,edges:selected.edges},{onCollision:"replace"});
  assert.equal(c.store.getNode("later"),undefined);
  assert.deepEqual(graph(c),[]);
  assert.deepEqual(redirects(c),[]);
  a.upsert({id:"next",content:"synthetic next"});
  const cycleDoc={...original,nodes:[],edges:[
    {from:"first",to:"next",kind:"REPLACED_BY" as const,weight:1,coactivation_count:0},
    {from:"next",to:"first",kind:"REPLACED_BY" as const,weight:1,coactivation_count:0},
  ]};
  assert.throws(()=>b.importStore(cycleDoc),/cycle/);
  assert.deepEqual(graph(c),[]);
  assert.deepEqual(redirects(c),[]);
}));

test("erasing the newest historical branch restores the previous link's original recorded event, despite target edit",()=>fixture((a,b,c)=>{
  a.upsert({id:"head",content:"synthetic head",valid_from:"2026-01-01T00:00:00Z"});
  const previous=a.upsert({id:"previous",content:"synthetic previous",valid_from:"2026-01-02T00:00:00Z",request_id:"previous"});
  const recent=a.upsert({id:"recent",content:"synthetic recent",valid_from:"2026-01-03T00:00:00Z",request_id:"recent"});
  a.recordCausal("head","previous","REPLACED_BY");
  const original=c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='head'").get();
  b.upsert({id:"previous",content:"synthetic revised previous",valid_from:"2026-02-01T00:00:00Z"});
  a.recordCausal("head","recent","REPLACED_BY");
  assert.equal(c.redirects.current("head"),"recent");
  const erased=eraseFacts(b.store.db,[{id:"recent"}],{now:Date.now()});
  assert.equal(erased.erased.length,1);
  assert.equal(c.store.getNode("recent"),undefined);
  assert.throws(()=>c.upsert({id:"recent",content:recent.node.content,valid_from:"2026-01-03T00:00:00Z",request_id:"recent"}),/privacy-erased/);
  assert.deepEqual(c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='head'").get(),original);
  assert.deepEqual(graph(c),redirects(c));
  assert.equal(c.redirects.current("head",Date.parse("2026-01-02T12:00:00Z")),"previous");
  assert.equal(c.redirects.current("head"),"previous");
  assert.equal(c.redirects.verify().ok,true);
  // Erasing never destroys a different retained request key.
  assert.deepEqual(c.upsert({id:"previous",content:previous.node.content,valid_from:"2026-01-02T00:00:00Z",request_id:"previous"}),previous);
}));

test("link-only rollback and explicit rebuild preserve original redirect time coordinates after an in-place target edit",()=>fixture((a,b,c)=>{
  for(const [id,valid_from] of [["a","2026-01-01T00:00:00Z"],["b","2026-01-02T00:00:00Z"],["c","2026-01-03T00:00:00Z"]] as const)
    a.upsert({id,content:"synthetic "+id,valid_from});
  a.recordCausal("a","b","REPLACED_BY");
  const original=c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get();
  a.upsert({id:"b",content:"synthetic b changed coordinates",valid_from:"2026-02-01T00:00:00Z"});
  const rebuilt=b.redirects.rebuild();
  assert.deepEqual(rebuilt.cycles,[]);
  assert.deepEqual(c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get(),original);
  const newest=a.recordCausal("a","c","REPLACED_BY");
  assert.equal(c.redirects.current("a"),"c");
  b.rollback(newest.commit.id);
  assert.deepEqual(c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get(),original);
  assert.equal(c.redirects.current("a",Date.parse("2026-01-02T12:00:00Z")),"b");
  assert.equal(c.redirects.verify().ok,true);
}));

test("erasing a noncanonical historical branch does not retime the surviving redirect",()=>fixture((a,b,c)=>{
  for(const [id,valid_from] of [["a","2026-01-01T00:00:00Z"],["b","2026-01-02T00:00:00Z"],["c","2026-01-03T00:00:00Z"]] as const)
    a.upsert({id,content:"synthetic "+id,valid_from});
  a.recordCausal("a","b","REPLACED_BY");
  a.recordCausal("a","c","REPLACED_BY");
  const current=c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get();
  a.upsert({id:"c",content:"synthetic c changed coordinates",valid_from:"2026-02-01T00:00:00Z"});
  eraseFacts(b.store.db,[{id:"b"}],{now:Date.now()});
  assert.deepEqual(c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get(),current);
  assert.equal(c.redirects.current("a",Date.parse("2026-01-04T00:00:00Z")),"c");
  assert.equal(c.redirects.verify().ok,true);
}));

test("warm local and cross-connection search and graph snapshots see a successful portability import",async()=>{
  const root=mkdtempSync(join(tmpdir(),"cortex-import-visible-"));
  const source=new MemoryService({dbPath:join(root,"source.db")});
  const dbPath=join(root,"shared.db");
  const agents=[0,1,2].map(()=>new MemoryService({dbPath}));
  try {
    source.upsert({id:"prior",content:"synthetic calibration limit 12",topic:"portability",valid_from:"2026-01-01T00:00:00Z"});
    source.upsert({id:"next",content:"synthetic calibration limit 29",topic:"portability",valid_from:"2026-01-02T00:00:00Z",replaces:["prior"],strict_replaces:true});
    const query="synthetic calibration limit";
    const {HANDLERS}=await import("../src/mcp/handlers.js");
    const read = async (service:MemoryService,as_of?:string) =>
      (await HANDLERS.memory_search({query,topic:"portability",mode:"lexical",...(as_of?{as_of}:{})},{service,now:Date.now()})).ranked as {id:string}[];
    for(const agent of agents){
      assert.deepEqual(await read(agent),[]);
      assert.equal(agent.indexed.nodes.size,0);
      assert.equal(agent.redirects.current("prior"),"prior");
    }
    agents[0]!.importStore(source.exportStore());
    for(const agent of agents){
      assert.deepEqual((await read(agent)).map(x=>x.id),["next"]);
      assert.deepEqual((await read(agent,"2026-01-01T12:00:00Z")).map(x=>x.id),["prior"]);
      assert.equal(agent.indexed.nodes.size,2);
      assert.deepEqual(agent.related("prior",{direction:"out",kinds:["REPLACED_BY"]}).nodes.map(x=>x.id),["next"]);
      assert.equal(agent.redirects.current("prior"),"next");
      assert.equal(agent.redirects.verify().ok,true);
    }
  }finally{
    source.close();
    for(const agent of agents)agent.close();
    rmSync(root,{recursive:true,force:true});
  }
});

test("rebuild repairs a same-edge derived timestamp from the provable modern ledger",()=>fixture((a,b,c)=>{
  a.upsert({id:"a",content:"synthetic old",valid_from:"2026-01-01T00:00:00Z"});
  a.upsert({id:"b",content:"synthetic next",valid_from:"2026-01-02T00:00:00Z",replaces:["a"],strict_replaces:true});
  const original=c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get();
  b.upsert({id:"b",content:"synthetic later edit",valid_from:"2026-02-01T00:00:00Z"});
  b.store.db.prepare("UPDATE memory_redirects SET effective_at=?,recorded_at=? WHERE from_id='a'")
    .run("2026-03-01T00:00:00.000Z","2026-03-01T00:00:00.000Z");
  const verify=c.redirects.verify();
  assert.equal(verify.ok,false);
  assert.ok(verify.issues.some(issue=>issue.includes("coordinates disagree")));
  assert.equal(c.redirects.current("a",Date.parse("2026-01-03T00:00:00Z")),"a");
  assert.equal(c.redirects.rebuild().cycles.length,0);
  assert.deepEqual(c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get(),original);
  assert.equal(c.redirects.current("a",Date.parse("2026-01-03T00:00:00Z")),"b");
  assert.equal(c.redirects.verify().ok,true);
}));

test("unlogged imported targets do not borrow an unrelated older modern node event",()=>fixture((a,b,c)=>{
  a.upsert({id:"a",content:"synthetic origin",valid_from:"2026-01-01T00:00:00Z"});
  a.upsert({id:"b",content:"synthetic original b",valid_from:"2026-01-02T00:00:00Z"});
  const exported=a.exportStore();
  const node=exported.nodes.find(n=>n.id==="b")!;
  b.importStore({...exported,nodes:[{...node,content:"synthetic imported b",valid_from:"2026-01-04T00:00:00.000Z"}],edges:[]},{onCollision:"replace"});
  b.recordCausal("a","b","REPLACED_BY");
  const original=c.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get();
  assert.equal((original as {effective_at:string}).effective_at,"2026-01-04T00:00:00.000Z");
  c.upsert({id:"b",content:"synthetic updated imported b",valid_from:"2026-02-01T00:00:00Z"});
  assert.equal(a.redirects.rebuild().cycles.length,0);
  assert.deepEqual(a.store.db.prepare("SELECT * FROM memory_redirects WHERE from_id='a'").get(),original);
  assert.equal(a.redirects.verify().ok,true);
}));

test("malformed modern coordinate lineage refuses rebuild and interrupted erasure atomically",()=>fixture((a,b,c)=>{
  a.upsert({id:"a",content:"synthetic origin",valid_from:"2026-01-01T00:00:00Z"});
  a.upsert({id:"b",content:"synthetic older",valid_from:"2026-01-02T00:00:00Z"});
  a.upsert({id:"c",content:"synthetic newest",valid_from:"2026-01-03T00:00:00Z",request_id:"newest"});
  const older=a.recordCausal("a","b","REPLACED_BY");
  a.recordCausal("a","c","REPLACED_BY");
  const db=b.store.db;
  const oldImage=db.prepare("SELECT after_json FROM commit_ops WHERE commit_id=? AND target_kind='edge'").pluck().get(older.commit.id) as string;
  db.prepare("UPDATE commit_ops SET after_json=? WHERE commit_id=? AND target_kind='edge'")
    .run(JSON.stringify({...JSON.parse(oldImage),to_id:"unrelated"}),older.commit.id);
  const beforeGraph=graph(c),beforeRedirects=redirects(c),beforeLedger=ledger(c);
  const beforeReceipt=c.store.writeRequest("newest");
  assert.throws(()=>b.redirects.rebuild(),/original redirect edge evidence/);
  assert.deepEqual(graph(c),beforeGraph);
  assert.deepEqual(redirects(c),beforeRedirects);
  assert.throws(()=>eraseFacts(b.store.db,[{id:"c"}],{now:Date.now()}),/original redirect edge evidence/);
  assert.equal(c.store.getNode("c")?.content,"synthetic newest");
  assert.deepEqual(c.store.writeRequest("newest"),beforeReceipt);
  assert.deepEqual(graph(c),beforeGraph);
  assert.deepEqual(redirects(c),beforeRedirects);
  assert.deepEqual(ledger(c),beforeLedger);
}));
