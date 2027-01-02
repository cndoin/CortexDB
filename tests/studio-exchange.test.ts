import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MemoryService} from "../src/storage/service.js";
import {captureLibrary,restoreLibrary} from "../src/storage/device-transfer.js";
import {runStudio} from "../app/lib/studio-library.js";
import {batches,conversationFile,maxBytes,parseTranscript,transcriptDigest,type Message,type Thread} from "../app/studio/model.js";

function rows(n:number):Message[]{
  return Array.from({length:n},(_,i)=>({
    id:"private-id-"+i,text:"第"+i+"条 · 日程 "+(i%3?"🎨":"🪶"),at:new Date(Date.UTC(2024,6,6,4,1,n-i)).toISOString(),
    saved:i%11===0,author:i%3===2?"me":i%3===1?"minimax-code":"codex"
  }));
}
const list=(s:MemoryService)=>(runStudio(s,{action:"list"}) as {threads:Thread[]}).threads;
const read=(s:MemoryService,id:string)=>(runStudio(s,{action:"read",id,limit:1000}) as {messages:Message[]}).messages;
async function fixture(original:Message[]){
  const file=conversationFile("Plans",original);
  assert.ok(!file.includes("private-id-"));
  const lines=parseTranscript(file,"pi","json"),chunks=batches(lines);
  const key={action:"import",id:randomUUID(),request:randomUUID(),title:"Plans",parts:chunks.length,
    total:lines.length,digest:await transcriptDigest(lines)};
  return {id:key.id,parts:chunks.map((lines,part)=>({...key,part,lines}))};
}
for(const n of [250,251,1000]){
  test("transcript "+n+" preserves order, author, time and saved flags across retries without asserting user authority",async()=>{
    const s=new MemoryService({dbPath:":memory:"});
    try{
      const original=rows(n),{parts,id}=await fixture(original);
      assert.equal(parts.length,Math.ceil(n/250));
      for(const p of parts){
        assert.ok(Buffer.byteLength(JSON.stringify(p))<=maxBytes);
        runStudio(s,p);runStudio(s,p);
        if(p.part+1<p.parts){
          assert.equal(s.indexed.nodes.size,0);
          assert.equal(list(s)[0].pendingImport?.next,p.part+1);
          assert.throws(()=>runStudio(s,{action:"pause",id,version:0,paused:false}),/conflict/);
        }
      }
      assert.equal(s.indexed.nodes.size,n);
      assert.equal(list(s)[0].pendingImport,undefined);
      for(const p of parts)runStudio(s,p);
      const actual=read(s,id);
      assert.equal(actual.length,n);
      assert.deepEqual(actual.map(({id,sequence,revision,...line})=>line),original.map(({id,...line})=>line));
      assert.ok(actual.every(m=>s.store.getNode(m.id)?.source_authority==="AI_INFERRED"));
      assert.throws(()=>runStudio(s,{...parts[0],lines:parts[0].lines.map(line=>({...line,saved:!line.saved}))}),/conflict/);
    }finally{s.close();}
  });
}

test("interruption is resumable after migration, a partial batch rolls back, and late or different batches cannot merge",async()=>{
  const s=new MemoryService({dbPath:":memory:"}),target=new MemoryService({dbPath:":memory:"});
  try{
    const {id,parts}=await fixture(rows(505));
    assert.throws(()=>runStudio(s,parts[2]),/conflict/);
    runStudio(s,parts[0]);
    assert.throws(()=>runStudio(s,parts[2]),/conflict/);
    assert.throws(()=>runStudio(s,{...parts[1],digest:"c".repeat(64)}),/conflict/);
    s.store.db.exec("CREATE TEMP TRIGGER fail_import BEFORE INSERT ON memory_nodes WHEN NEW.content LIKE '第271条%' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
    assert.throws(()=>runStudio(s,parts[1]),/interrupted/);
    assert.equal(read(s,id).length,250);
    restoreLibrary(target,captureLibrary(s,8_000_000).image);
    assert.ok(list(target)[0].paused);
    assert.equal(target.indexed.nodes.size,0);
    parts.forEach(p=>runStudio(target,p));
    assert.equal(read(target,id).length,505);
    assert.equal(target.indexed.nodes.size,505);
  }finally{s.close();target.close();}
});

test("transcript chunks are bounded by wire bytes, including escaping and UTF-8, and the native format fails closed",async()=>{
  const {parts}=await fixture(rows(26).map(m=>({...m,text:"\t\n日🌅\"\\".repeat(2100)})));
  assert.ok(parts.length>1);
  for(const p of parts)assert.ok(Buffer.byteLength(JSON.stringify({...p,group:"my-group"}))<=maxBytes);
  const raw=conversationFile("Project",rows(3)),file=JSON.parse(raw);
  for(const delta of [{thought:true},{role:"tool"},{role:"system"},{at:"tomorrow"},{saved:"yes"},{hidden:true},{reasoning:"text"}]){
    const changed=JSON.stringify({...file,messages:[{...file.messages[0],...delta}]});
    assert.throws(()=>parseTranscript(changed,"pi","json"),/format/);
  }
  assert.throws(()=>parseTranscript(JSON.stringify({...file,version:2}),"pi","json"),/format/);
  assert.equal(parseTranscript(JSON.stringify({messages:rows(251).map(m=>({role:"assistant",content:m.text,at:m.at}))}),"pi","json").length,251);
});

test("only the same interrupted selection resumes a cross-library copy, and incompatible chunks stay paused",async()=>{
  const s=new MemoryService({dbPath:":memory:"});
  try{
    const lines=parseTranscript(conversationFile("Origin",rows(251)),"pi","json")
      .map((m,i)=>({...m,origin:(i+1).toString(16).padStart(64,"0")}));
    const digest=await transcriptDigest(lines),[head,tail]=batches(lines);
    const key={id:randomUUID(),request:randomUUID(),action:"import",title:"Copy",total:251,parts:2,digest};
    const pending=(input:string)=>(runStudio(s,{action:"pendingCopy",digest:input}) as {receipt:null|{id:string;next:number}}).receipt;
    assert.equal(pending(digest),null);
    runStudio(s,{...key,lines:head,part:0});
    assert.equal(pending(digest)?.next,1);
    assert.equal(pending(digest)?.id,key.id);
    assert.equal(pending(await transcriptDigest(lines.slice(1))),null);
    assert.throws(()=>runStudio(s,{...key,part:1,lines:tail.map(({origin,...m})=>m)}),/conflict/);
    assert.equal(s.indexed.nodes.size,0);
    assert.equal(pending(digest)?.next,1);
    runStudio(s,{...key,part:1,lines:tail});
    assert.equal(pending(digest),null);
    assert.equal(read(s,key.id).length,251);
    assert.equal(s.indexed.nodes.size,251);
  }finally{s.close();}
});
