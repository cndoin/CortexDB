import {test} from "node:test";
import assert from "node:assert/strict";
import {existsSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {MemoryService} from "../src/storage/service.js";
import {encryptText} from "../src/storage/encryption.js";
import {rotateKey} from "../src/storage/rotation.js";
import {getService} from "../app/lib/service.js";
import {runStudio} from "../app/lib/studio-library.js";
import {handleStudio} from "../app/lib/studio-request.js";
import {parseTranscript,type Thread,type Message} from "../app/studio/model.js";
import {operations,overlaySpaces,parseSpaces,examples} from "../app/studio/spaces.js";
import {languages,labels} from "../app/studio/languages.js";

function library(callback:(s:MemoryService)=>void){
  const root=mkdtempSync(join(tmpdir(),"studio-"));
  const service=new MemoryService({dbPath:join(root,"chat.db")});
  try{callback(service);}finally{service.close();rmSync(root,{recursive:true,force:true,maxRetries:6});}
}
function start(service:MemoryService) {
  const id=randomUUID();
  runStudio(service,{action:"start",id,request:randomUUID(),title:"Design",lines:[{author:"me",text:"Brief"},{author:"minimax-code",text:"Concept"}]});
  return id;
}
const threads=(s:MemoryService,group="")=>(runStudio(s,{action:"list",group}) as {threads:Thread[]}).threads;
const messages=(s:MemoryService,id:string)=>(runStudio(s,{action:"read",id}) as {messages:Message[]}).messages;

test("Studio and MCP use the same canonical text and session, edits detect stale versions, trash is reversible",()=>library(s=>{
  const id=start(s);
  const before=threads(s)[0];
  assert.equal(before.title,"Design");
  assert.equal(before.count,2);
  assert.equal(messages(s,id)[1].author,"minimax-code");
  const note={action:"append",id,request:randomUUID(),lines:[{author:"me",text:"Independent concept"}]};
  runStudio(s,note);runStudio(s,note);
  assert.equal(messages(s,id).length,3);
  s.upsert({content:"Cross process",session_id:id});
  const incoming=messages(s,id).at(-1)!;
  assert.equal(incoming.text,"Cross process");
  runStudio(s,{action:"save",id,node:incoming.id,saved:true});
  assert.ok(messages(s,id).at(-1)!.saved);
  runStudio(s,{action:"edit",id,version:0,title:"Plan",state:"archive",pinned:true});
  assert.throws(()=>runStudio(s,{action:"edit",id,version:0,state:"trash"}),/conflict/);
  assert.throws(()=>runStudio(s,{...note,request:randomUUID()}),/conflict/);
  runStudio(s,{action:"edit",id,version:1,state:"trash"});
  assert.equal(threads(s)[0].state,"trash");
  assert.ok(s.store.getNode(incoming.id));
  runStudio(s,{action:"edit",id,version:2,state:"inbox"});
  assert.ok(threads(s)[0].pinned);
  assert.equal(threads(s)[0].title,"Plan");
  assert.equal(messages(s,id).length,4);
}));

test("refuses malformed imports atomically and hides task context, guardrails and superseded content",()=>library(s=>{
  assert.throws(()=>runStudio(s,{id:randomUUID(),title:"bad",action:"start",request:randomUUID(),
    lines:[{author:"me",text:"first"},{author:"root",text:"forbidden"}]}),/invalid/);
  assert.equal(s.stats().nodes,0);
  s.upsert({content:"No session"});
  s.upsert({content:"Protected",session_id:"scoped-task:111"});
  s.upsert({content:"Hidden",is_guardrail:true,session_id:"show"});
  s.upsert({content:"Visible",session_id:"show"});
  assert.equal(threads(s).length,2);
  assert.equal(messages(s,"")[0].text,"No session");
  assert.equal(messages(s,"show").length,1);
  assert.equal(threads(s,"group").length,2);
  assert.throws(()=>messages(s,"scoped-task:111"),/invalid/);
  const another=start(s);
  assert.throws(()=>runStudio(s,{action:"save",id:"show",node:messages(s,another)[0].id,saved:true}),/missing/);
  assert.throws(()=>runStudio(s,{action:"read",id:"show",before:messages(s,another)[0].id}),/conflict/);
  const later=runStudio(s,{action:"read",id:another,limit:1}) as {messages:Message[];more:boolean};
  assert.ok(later.more);
  const prev=runStudio(s,{action:"read",id:another,limit:1,before:later.messages[0].id}) as {messages:Message[];more:boolean};
  assert.equal(prev.messages[0].text,"Brief");assert.equal(prev.more,false);
}));

test("transcript parser keeps visible user and assistant messages, ignores tool calls, system and hidden data",()=>{
  const raw=[
    {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:"question"}]}},
    {type:"response_item",payload:{type:"function_call_output",role:"assistant",content:"secret"}},
    {type:"assistant",message:{role:"assistant",content:[{type:"thinking",text:"secret"},{type:"text",text:"answer"}]}},
    {type:"message",message:{role:"assistant",content:[{type:"toolCall",text:"secret"}]}},
    {type:"message",message:{role:"system",content:"secret"}},
    {type:"gemini",content:"next"}
  ].map(r=>JSON.stringify(r)).join("\n");
  const parsed=parseTranscript(raw,"gemini","jsonl");
  assert.deepEqual(parsed.map(r=>r.text),["question","answer","next"]);
  assert.equal(parsed[1].author,"gemini");
  assert.throws(()=>parseTranscript("{}", "codex","json"),/format/);
  assert.throws(()=>parseTranscript("x".repeat(16001),"codex","txt"),/size/);
  assert.equal(parseTranscript('{"messages":[{"role":"assistant","author":"pi","content":"foo"}]}',"codex","json")[0].author,"pi");
});

test("transcripts exclude hidden and conflicting envelopes and reject lossy or ambiguous JSON",()=>{
  const records=[
    {type:"tool_result",message:{role:"assistant",content:"tool secret"}},
    {type:"assistant",message:{role:"user",content:"conflicting sender"}},
    {type:"response_item",hidden:true,payload:{type:"message",role:"assistant",content:"hidden answer"}},
    {role:"user",type:"message",isMeta:true,content:"private metadata"},
    {role:"assistant",type:"message",thought:true,content:"reasoning"},
    {type:"gemini",content:[{text:"First"},{thought:true,text:"secret"},{type:"text",text:"你好🙂"}]},
    {role:"assistant",content:[{type:"tool_call",text:"tool command"},{type:"text",text:"Final"}]},
  ];
  assert.deepEqual(parseTranscript(JSON.stringify({messages:records}),"gemini","json"),[
    {author:"gemini",text:"First\n你好🙂"},{author:"gemini",text:"Final"},
  ]);
  assert.throws(()=>parseTranscript('[{"role":"user","r\\u006fle":"assistant","content":"ambiguous"}]',"pi","json"),/ambiguous/);
  for(const content of ["bad\ud800","bad\u0000"]){
    assert.throws(()=>parseTranscript(JSON.stringify([{role:"user",content}]),"codex","json"),/format/);
  }
});

test("imports preserve display labels without granting authority and reserve the complete receipt batch",()=>library(s=>{
  const id=randomUUID();
  const lines=[{author:"me",text:"Imported statement"},{author:"codex",text:"Imported answer"}];
  const batch={action:"start",id,request:randomUUID(),lines,title:"Review"};
  runStudio(s,batch);runStudio(s,batch);
  const first=messages(s,id)[0];
  assert.equal(first.author,"me");
  assert.equal(s.store.getNode(first.id)?.source_authority,"AI_INFERRED");
  for(const change of [
    {lines:lines.slice(0,1)},{lines:[...lines,lines[0]]},{title:"Changed"},
    {lines:[lines[0],{...lines[1],author:"pi"}]},{lines:[{...lines[0],text:"Changed"},lines[1]]},
  ])assert.throws(()=>runStudio(s,{...batch,...change}),/conflict/);
  assert.equal(messages(s,id).length,2);
  const note={action:"append",id,request:randomUUID(),lines:[{author:"me",text:"Typed statement"}]};
  runStudio(s,note);runStudio(s,note);
  assert.throws(()=>runStudio(s,{...note,lines:[...note.lines,lines[1]]}),/conflict/);
  const after=messages(s,id);
  assert.equal(after.length,3);
  assert.equal(s.store.getNode(after.at(-1)!.id)?.source_authority,"USER_STATED");
  assert.throws(()=>runStudio(s,{action:["edit"],id,version:0,state:"trash"}),/invalid/);
  assert.equal(threads(s)[0].state,"inbox");
}));

test("a late failed import rolls back all metadata, nodes and receipts and the request is reusable",()=>library(s=>{
  const id=randomUUID(),request=randomUUID();
  const batch={action:"start",id,request,title:"Atomic",lines:[{author:"pi",text:"First"},{author:"me",text:"Second"}]};
  const db=s.store.db;
  db.exec("CREATE TEMP TRIGGER reject_second BEFORE INSERT ON memory_nodes WHEN NEW.content='Second' BEGIN SELECT RAISE(ABORT, 'test failure'); END");
  assert.throws(()=>runStudio(s,batch),/test failure/);
  for(const table of ["memory_nodes","memory_write_requests","memory_commits","memory_ids","commit_ops"]){
    assert.equal(db.prepare("SELECT COUNT(*) FROM "+table).pluck().get(),0,table);
  }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='studio_threads'").get(),undefined);
  db.exec("DROP TRIGGER reject_second");
  runStudio(s,batch);
  assert.equal(messages(s,id).length,2);
  assert.equal(db.prepare("SELECT count(*) FROM memory_write_requests").pluck().get(),2);
}));

test("plaintext reserved ciphertext prefixes never make the library inaccessible on reopen",()=>{
  const root=mkdtempSync(join(tmpdir(),"studio-prefix-"));
  const options={dbPath:join(root,"memory.db")};
  let s=new MemoryService(options);
  try{
    const id=start(s);
    for(const content of ["cdbe1:1:literal","CDBE1:1:literal"]){
      assert.throws(()=>s.upsert({content}),/reserved ciphertext prefix/);
      assert.throws(()=>runStudio(s,{action:"append",request:randomUUID(),id,lines:[{author:"me",text:content}]}),/invalid/);
      assert.throws(()=>runStudio(s,{action:"edit",id,title:content,version:0}),/invalid/);
    }
    s.close();s=new MemoryService(options);
    assert.equal(messages(s,id).length,2);
    assert.equal(s.stats().nodes,2);
  }finally{s.close();rmSync(root,{recursive:true,force:true,maxRetries:6});}
});

test("title rotation checks every key, blocks stale writers and preserves bookmarks across a reopen",()=>{
  const root=mkdtempSync(join(tmpdir(),"studio-rotate-"));
  const oldKey=Buffer.alloc(32,3),newKey=Buffer.alloc(32,5);
  const options={dbPath:join(root,"memory.db"),encryptionKey:oldKey,fullTextIndex:false,redactLedgerContent:true};
  let s=new MemoryService(options);
  try{
    const id=start(s),node=messages(s,id)[1].id;
    runStudio(s,{action:"save",id,node,saved:true});
    const {db}=s.store;
    const readTitle=()=>db.prepare("SELECT title FROM studio_threads WHERE id=?").pluck().get(id) as string;
    const original=readTitle();
    assert.equal(rotateKey(db,oldKey,newKey,{dryRun:true}).studioTitles,1);
    assert.equal(readTitle(),original);
    const setTitle=db.prepare("UPDATE studio_threads SET title=? WHERE id=?");
    setTitle.run(encryptText("Wrong key",newKey),id);
    assert.throws(()=>rotateKey(db,oldKey,newKey),/Studio title/);
    assert.equal(messages(s,id)[0].text,"Brief");
    setTitle.run(original,id);
    assert.equal(rotateKey(db,oldKey,newKey).studioTitles,1);
    assert.notEqual(readTitle(),original);
    assert.throws(()=>runStudio(s,{action:"edit",id,title:"Stale",version:0}),/authenticate/);
    assert.throws(()=>s.upsert({content:"Stale writer"}),/authenticate/);
    s.close();s=new MemoryService({...options,encryptionKey:newKey});
    assert.equal(threads(s)[0].title,"Design");
    assert.equal(messages(s,id)[1].text,"Concept");
    assert.equal(messages(s,id)[1].saved,true);
    assert.equal(s.stats().nodes,2);
  }finally{s.close();rmSync(root,{recursive:true,force:true,maxRetries:6});}
});

test("localhost JSON gate, no guessed group paths, no group operations without explicit manager",async()=>{
  const send=(input:string,origin="http://127.0.0.1:3333")=>handleStudio(new Request("http://127.0.0.1:3333/api/studio",{
    method:"POST",headers:{"content-type":"application/json",origin},body:input
  }));
  assert.equal((await send('{"action":"list","group":"x"}',"https://example.com")).status,403);
  assert.equal((await send('{"action":"list","group":"x"}')).status,403);
  assert.equal((await send('{"action":"list","group":"../x"}')).status,400);
  assert.equal((await send('{"action":"list","group":"x","group":""}')).status,400);
  assert.equal((await send("a".repeat(786433))).status,413);
});

test("Studio validates before opening spaces, isolates overlapping groups, and enforces read-only at SQLite",async()=>{
  const root=mkdtempSync(join(tmpdir(),"studio-groups-"));
  const env=process.env;
  const saved=Object.fromEntries(Object.entries(env).filter(([key])=>key.startsWith("CORTEXDB_")));
  const resetEnv=()=>{for(const key of Object.keys(env))if(key.startsWith("CORTEXDB_"))delete env[key];};
  const cache=globalThis as {__cortexService?:MemoryService};
  const original=cache.__cortexService;
  const path=join(root,"primary.db");
  const groupPath=(group:string)=>join(root,".cortexdb","shared",group,"memory.db");
  const send=(input:unknown)=>handleStudio(new Request("http://127.0.0.1:3333/api/studio",{
    method:"POST",headers:{"content-type":"application/json",origin:"http://127.0.0.1:3333"},
    body:input instanceof ArrayBuffer?input:JSON.stringify(input),
  }));
  try{
    resetEnv();delete cache.__cortexService;
    Object.assign(env,{CORTEXDB_PATH:path,CORTEXDB_STUDIO_SAMPLE_HOME:root,CORTEXDB_STUDIO_PORTABLE:"1"});
    const group="alpha",id=randomUUID(),request=randomUUID();
    const start={action:"start",group,id,request,title:"Review",lines:[{author:"pi",text:"Alpha"}]};
    assert.equal((await send({...start,lines:[{author:"unknown",text:"Bad"}]})).status,400);
    assert.equal((await send({...start,title:"CDBE1:1:reserved"})).status,400);
    assert.equal((await send({...start,group:"",lines:[{author:"me",text:"Bad\ud800"}]})).status,400);
    const badUtf8=new TextEncoder().encode(JSON.stringify(start));
    badUtf8[badUtf8.length-5]=255;
    assert.equal((await send(badUtf8.buffer)).status,400);
    assert.equal((await send({action:"list",group})).status,200);
    assert.equal(existsSync(groupPath(group)),false);
    assert.equal(existsSync(path),false);
    env.CORTEXDB_FILE_KEY_FILE=join(root,"absent-file-key");
    assert.equal((await send(start)).status,409);
    delete env.CORTEXDB_FILE_KEY_FILE;
    assert.equal(existsSync(groupPath(group)),false);
    assert.equal((await send(start)).status,200);
    assert.equal((await send({...start,group:"beta",lines:[{author:"pi",text:"Beta"}]})).status,200);
    const read=async(group:string)=>(await (await send({action:"read",group,id})).json()).messages as Message[];
    assert.deepEqual((await read("alpha")).map(m=>m.text),["Alpha"]);
    assert.deepEqual((await read("beta")).map(m=>m.text),["Beta"]);
    assert.equal(existsSync(path),false);
    env.CORTEXDB_READ_ONLY="1";
    assert.deepEqual(await (await send({action:"mode"})).json(),{sample:true,manager:false,group:null,readOnly:true,portable:true});
    assert.equal((await send({...start,group:"gamma"})).status,403);
    assert.equal(existsSync(groupPath("gamma")),false);
    const missing=join(root,"missing.key");
    env.CORTEXDB_KEY_FILE=missing;
    const list={action:"list",group:""};
    assert.equal((await send(list)).status,503);
    assert.equal(existsSync(missing),false);
    delete env.CORTEXDB_KEY_FILE;
    assert.equal((await send(list)).status,503);
    assert.equal(existsSync(path),false);
    const primary=new MemoryService({dbPath:path});
    primary.close();
    assert.equal((await send(list)).status,200);
    assert.equal(getService().store.db.readonly,true);
    assert.throws(()=>getService().upsert({content:"Blocked"}),/readonly|read-only/i);
    assert.equal((await send({...start,group:""})).status,403);
    assert.equal(getService().stats().nodes,0);
  }finally{
    cache.__cortexService?.close();
    cache.__cortexService=original;
    resetEnv();Object.assign(env,saved);
    rmSync(root,{recursive:true,force:true,maxRetries:6});
  }
});

test("only explicit edits create leave operations, unknown profiles are rejected, locale rows complete",()=>{
  const draft=parseSpaces(JSON.stringify(examples));
  assert.throws(()=>parseSpaces(JSON.stringify([...draft,draft[0]])));
  const snapshot={schema_version:1 as const,agents:[],groups:[{name:"product",members:[{agent:"cursor" as const,state:"matching" as const,access:"read-only" as const}]}]};
  const product=overlaySpaces(draft,snapshot)[1];
  assert.equal(product.people.cursor,"read-only");
  assert.ok(!operations(product,snapshot).operations.some(op=>op.target==="cursor"));
  delete product.people.cursor;product.removed.push("cursor");
  assert.equal(operations(product,snapshot).operations.find(op=>op.target==="cursor")?.action,"leave");
  for(const row of Object.values(labels)){assert.equal(row.length,languages.length);assert.ok(row.every(cell=>cell.trim()));}
});

test("Studio titles use the store key and survive reopening, and a long conversation pages without missing ties",()=>{
  const root=mkdtempSync(join(tmpdir(),"studio-encrypted-"));
  const options={dbPath:join(root,"encrypted.db"),encryptionKey:Buffer.alloc(32,9)};
  let s=new MemoryService(options);
  try{
    const id=start(s);
    const raw=()=>JSON.stringify(s.store.db.prepare("SELECT * FROM studio_threads").all());
    assert.ok(!raw().includes("Design"));
    runStudio(s,{action:"edit",id,title:"Secret internal conversation",version:0});
    assert.ok(!raw().includes("Secret internal conversation"));
    s.close();s=new MemoryService(options);
    assert.equal(threads(s)[0].title,"Secret internal conversation");
    const at=new Date(Date.now()-10_000).toISOString();
    s.bulkLoad(Array.from({length:1121},(_,i)=>({id:"page_"+i,session_id:"past",content:"Entry "+i,recorded_at:at,valid_from:at})));
    let before:string|undefined;
    const seen=new Set<string>();
    do{
      const result=runStudio(s,{action:"read",id:"past",limit:250,before}) as {messages:Message[];more:boolean};
      for(const line of result.messages){assert.ok(!seen.has(line.id));seen.add(line.id);}
      before=result.more?result.messages[0].id:undefined;
    }while(before);
    assert.equal(seen.size,1121);
  }finally{s.close();rmSync(root,{recursive:true,force:true,maxRetries:6});}
});
