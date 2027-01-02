import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {MemoryService} from "../src/storage/service.js";
import {search,context,history,manage} from "../src/mcp/handlers.js";
import {captureLibrary,restoreLibrary} from "../src/storage/device-transfer.js";
import {runStudio} from "../app/lib/studio-library.js";
import type {Message} from "../app/studio/model.js";
import {POST} from "../app/api/memories/route.js";

const original="海棠项目中的默认请求超时是30秒。", content="海棠项目中的默认请求超时是90秒。";
const query="海棠项目中的默认请求超时";
const memory=()=>new MemoryService({dbPath:":memory:"});
const read=(s:MemoryService,id:string,options={})=>(runStudio(s,{action:"read",id,...options}) as {messages:Message[]}).messages;
function seed(s:MemoryService){
  const id=randomUUID();
  runStudio(s,{action:"start",id,request:randomUUID(),title:"海棠",lines:[{author:"codex",text:original},{author:"me",text:"Review the logo."}]});
  const [first,last]=read(s,id);
  runStudio(s,{action:"save",id,node:first.id,saved:true});
  return {id,first,last};
}
async function correct(node:string,before=original,after=content){
  const origin="http://127.0.0.1:4000";
  return POST(new Request(origin+"/api/memories",{method:"POST",headers:{"Content-Type":"application/json",origin},
    body:JSON.stringify({action:"correct",id:node,original:before,content:after})}));
}
async function inspector(work:(s:MemoryService)=>Promise<void>){
  const g=globalThis as typeof globalThis&{__cortexService?:MemoryService};
  const prior=g.__cortexService,s=memory();
  g.__cortexService=s;
  try{await work(s);}finally{g.__cortexService=prior;s.close();}
}

test("Inspector correction stays in the original timeline and search, carries a bookmark and distinguishes editor from speaker",()=>inspector(async s=>{
  const {id,first,last}=seed(s);
  await delay(12);
  const [a,b]=await Promise.all([correct(first.id),correct(first.id)]);
  assert.equal(a.status,200);
  assert.equal(b.status,409);
  const data=await a.json();
  assert.equal(s.store.getNode(data.id)?.session_id,id);
  assert.equal(read(s,"").length,0);
  const [next,end]=read(s,id);
  assert.equal(next.id,data.id);
  assert.equal(next.text,content);
  assert.equal(next.saved,true);
  assert.equal(next.author,"me");
  assert.equal(next.originalAuthor,"codex");
  assert.equal(next.previous,first.id);
  assert.equal(next.at,first.at);
  assert.equal(end.id,last.id);
  assert.equal(read(s,id,{before:end.id,limit:1})[0].id,next.id);
  for(const scope of [{},{session_id:id}]){
    const env={service:s,now:Date.now()};
    const hits=await search({query,top_k:5,...scope},env);
    assert.equal(hits.ranked[0]?.content,content);
    const prompt=await context({query,top_k:5,max_tokens:800,...scope},env);
    assert.ok(String(prompt.context).includes(content)&&!String(prompt.context).includes(original));
  }
  const target=memory();
  try{
    const {image}=captureLibrary(s,1_000_000);
    restoreLibrary(target,image);
    assert.deepEqual(read(target,id),read(s,id));
  }finally{target.close();}
}));

test("Studio correct and history enforce session, compare-and-set and chain order across revision and restore",async()=>{
  const s=memory();
  try{
    const {id,first}=seed(s),other=seed(s).id;
    const edit={action:"correct",id,node:first.id,original,content};
    await delay(10);
    assert.throws(()=>runStudio(s,{...edit,id:other}),/conflict/);
    assert.throws(()=>runStudio(s,{...edit,original:"stale"}),/conflict/);
    runStudio(s,edit);
    assert.throws(()=>runStudio(s,edit),/conflict/);
    const next=read(s,id)[0];
    const history={action:"history",id,node:next.id};
    assert.throws(()=>runStudio(s,{...history,id:other}),/missing/);
    await delay(10);
    runStudio(s,{...edit,node:next.id,original:content,content:original});
    const current=read(s,id)[0];
    assert.ok(current.saved);
    assert.equal(current.originalAuthor,"codex");
    assert.notEqual(current.id,first.id);
    const versions=runStudio(s,{...history,node:current.id}) as {versions:Message[]};
    assert.deepEqual(versions.versions.map(v=>v.text),[original,content,original]);
    assert.deepEqual(versions.versions.map(v=>v.author),["me","me","codex"]);
    assert.equal(read(s,other)[0].text,original);
  }finally{s.close();}
});

test("Inspector preserves empty session, and rejects task-scoped, guardrail and archived corrections",()=>inspector(async s=>{
  const rows=[{}, {session_id:"scoped-task:hidden"},{is_guardrail:true},{session_id:"archived"}].map(
    opts=>s.upsert({content:original,...opts}).node.id);
  s.archive([rows[3]]);
  await delay(10);
  for(const node of rows.slice(1))assert.equal((await correct(node)).status,409);
  assert.equal((await correct(rows[0])).status,200);
  assert.equal(read(s,"")[0].text,content);
  assert.equal(read(s,"").length,1);
}));

test("pause survives refresh and transfer, filters related, scoped reads, MCP history and future additions without disabling guardrails",async()=>{
  const s=memory(),target=memory();
  try{
    const {id,first,last}=seed(s);
    const other=s.upsert({session_id:"other",content:"Separate public record"}).node.id;
    s.recordCausal(other,first.id,"CAUSED_BY");
    const guard=s.upsert({session_id:id,content:"Never publish without review",is_guardrail:true}).node.id;
    s.archive([last.id]);
    const env={service:s,now:Date.now()};
    const readAgent=async()=>JSON.stringify(await Promise.all([
      search({query,session_id:id},env),context({query},env),history({id:first.id},env),
      history({},env),manage({op:"related",id:other},env)
    ]));
    assert.ok((await readAgent()).includes(original));
    runStudio(s,{action:"pause",id,version:0,paused:true});
    assert.throws(()=>runStudio(s,{action:"pause",id,version:0,paused:false}),/conflict/);
    assert.ok(!(await readAgent()).includes(original));
    assert.equal(s.indexed.nodes.has(first.id),false);
    assert.equal(s.indexed.nodes.has(guard),true);
    assert.equal(read(s,id)[0].text,original);
    const future=s.upsert({session_id:id,content:"New arrival after pause"}).node.id;
    assert.ok(!s.indexed.nodes.has(future));
    const portable=s.exportStore();
    assert.ok(portable.nodes.find(n=>n.id===first.id)?.archived_at);
    assert.ok(!portable.nodes.find(n=>n.id===guard)?.archived_at);
    restoreLibrary(target,captureLibrary(s,1_000_000).image);
    assert.ok(!target.indexed.nodes.has(first.id));
    for(const active of [s,target]){
      runStudio(active,{action:"pause",id,version:1,paused:false});
      assert.ok(active.indexed.nodes.has(first.id)&&active.indexed.nodes.has(future));
      assert.ok(!active.indexed.nodes.has(last.id));
    }
    assert.ok((await readAgent()).includes(original));
    assert.throws(()=>runStudio(s,{action:"pause",id:"",version:0,paused:true}),/invalid/);
  }finally{s.close();target.close();}
});

test("delete requires trash, exact recent plan and typed phrase, scrubs old versions, leaves protected and unrelated rows",async()=>{
  const s=memory();
  try{
    const {id,first}=seed(s);
    await delay(10);
    runStudio(s,{action:"correct",id,node:first.id,original,content});
    const guard=s.upsert({session_id:id,is_guardrail:true,content:"Retain rule."}).node.id;
    const other=s.upsert({session_id:"other",content:"Keep this"}).node.id;
    const plan=()=>runStudio(s,{action:"erasePreview",id,version:1}) as {count:number;guardrails:number;receipt:string;phrase:string};
    const erase=(p:ReturnType<typeof plan>,confirm=p.phrase)=>runStudio(s,{action:"erase",id,version:1,receipt:p.receipt,confirm});
    assert.throws(plan,/conflict/);
    runStudio(s,{action:"edit",state:"trash",version:0,id});
    const firstPlan=plan();
    assert.equal(firstPlan.count,3);
    assert.equal(firstPlan.guardrails,1);
    assert.throws(()=>erase(firstPlan,"DELETE"),/conflict/);
    s.upsert({session_id:id,content:"Arrived while user was reading preview"});
    assert.throws(()=>erase(firstPlan),/conflict/);
    assert.equal(read(s,id).length,3);
    erase(plan());
    assert.throws(plan,/conflict/);
    assert.equal(read(s,id).length,0);
    assert.ok(s.store.getNode(other)&&s.store.getNode(guard));
    const snap=JSON.stringify(captureLibrary(s,1_000_000).image);
    assert.ok(!snap.includes(original)&&!snap.includes(content));
  }finally{s.close();}
});

test("future correction remains in the same conversation, changes only at the boundary and follows bookmark changes",async()=>{
  const s=memory();
  try{
    const {id,first}=seed(s);
    await delay(10);
    const at=Date.now()+120_000,effective=new Date(at).toISOString();
    const edit={action:"correct",id,node:first.id,original,content,effective};
    const next=runStudio(s,edit) as {id:string};
    assert.equal(read(s,id)[0].text,original);
    assert.equal(read(s,id)[0].until,effective);
    assert.throws(()=>runStudio(s,edit),/conflict/);
    runStudio(s,{action:"save",id,node:first.id,saved:false});
    assert.equal(s.store.db.prepare("SELECT saved FROM studio_line_info WHERE node=?").pluck().get(next.id),0);
    const results=async(now:number)=>JSON.stringify((await search({query,session_id:id},{service:s,now})).ranked);
    assert.ok((await results(at-1)).includes(original));
    assert.ok(!(await results(at-1)).includes(content));
    assert.ok((await results(at)).includes(content));
    assert.ok(!(await results(at)).includes(original));
  }finally{s.close();}
});

test("legacy feed repair is preview-only until confirmed and skips ambiguous parents",async()=>{
  const s=memory();
  try{
    const {id,first}=seed(s),a=seed(s),b=seed(s);
    await delay(15);
    const orphan=s.upsert({content,source:"USER_STATED",replaces:[first.id],strict_replaces:true}).node.id;
    const multiple=s.upsert({content,source:"USER_STATED",replaces:[a.first.id,b.first.id],strict_replaces:true}).node.id;
    const preview=()=>(runStudio(s,{id:"",action:"detached"}) as {items:{node:string;receipt:string}[]}).items;
    const snap=s.stats();
    assert.deepEqual(preview().map(p=>p.node),[orphan]);
    assert.deepEqual(s.stats(),snap);
    assert.equal(read(s,"").length,2);
    const choice=preview()[0];
    const command={action:"repair",id:"",node:choice.node,receipt:choice.receipt};
    assert.throws(()=>runStudio(s,{...command,node:multiple}),/conflict/);
    assert.throws(()=>runStudio(s,{...command,receipt:"stale"}),/conflict/);
    runStudio(s,command);
    assert.throws(()=>runStudio(s,command),/conflict/);
    assert.deepEqual(preview(),[]);
    assert.deepEqual(read(s,"").map(m=>m.id),[multiple]);
    assert.equal(read(s,id)[0].id,orphan);
    assert.equal(read(s,id)[0].saved,true);
    assert.equal(read(s,id)[0].previous,first.id);
  }finally{s.close();}
});
