import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {MemoryService} from "../src/storage/service.js";
import {runStudio} from "../app/lib/studio-library.js";
import {correctionCandidate,type Message} from "../app/studio/model.js";
import type {Hit} from "../app/lib/studio-search.js";

const find=(s:MemoryService,query:string,opts={})=>runStudio(s,{action:"find",query,...opts}) as {hits:Hit[];cursor:number|null};
const read=(s:MemoryService,id:string,opts={})=>(runStudio(s,{action:"read",id,...opts}) as {messages:Message[]}).messages;

for(const encrypted of [false,true]){
  test("full conversation locator covers earlier pages, bookmark and literal CJK/file terms "+(encrypted?"(encrypted)":"(plain)"),()=>{
    const s=new MemoryService({dbPath:":memory:",...(encrypted?{encryptionKey:Buffer.alloc(32,7),redactLedgerContent:true,fullTextIndex:false}:{})});
    try{
      const id=randomUUID();
      const lines=Array.from({length:250},(_,i)=>({author:i?"pi":"codex",text:i?"计划进度 "+i:"跨端项目 · 雪豹数据 · Ｆоо-资料_50%.PDF"}));
      runStudio(s,{action:"start",id,request:randomUUID(),title:"History",lines});
      runStudio(s,{action:"append",id,request:randomUUID(),lines:[{author:"me",text:"Latest"}]});
      const first=find(s,"雪豹数据",{author:"codex",id}).hits[0];
      assert.ok(first);
      assert.ok(!read(s,id).some(r=>r.id===first.node));
      assert.equal(read(s,id,{around:first.node,limit:7})[0].id,first.node);
      assert.equal(find(s,"资料_50%.pdf").hits.length,1);
      assert.equal(find(s,"资料_50%.pdf",{author:"pi"}).hits.length,0);
      assert.equal(find(s,"雪豹",{id:""}).hits.length,0);
      assert.equal(find(s,"雪豹",{from:"2100-01-01T00:00:00.000Z"}).hits.length,0);
      assert.equal(find(s,"",{saved:true}).hits.length,0);
      runStudio(s,{action:"save",id,node:first.node,saved:true});
      assert.equal(find(s,"",{saved:true}).hits[0].node,first.node);
      const found=new Set();let cursor:number|null=null;
      do{
        const page=find(s,"进度",cursor?{cursor}:{});
        page.hits.forEach(h=>found.add(h.node));cursor=page.cursor;
      }while(cursor);
      assert.equal(found.size,249);
      runStudio(s,{action:"edit",id,version:0,state:"archive"});
      assert.equal(find(s,"雪豹",{state:"inbox"}).hits.length,0);
      assert.equal(find(s,"雪豹",{state:"archive"}).hits.length,1);
      assert.throws(()=>find(s,"雪豹",{id:"scoped-task:abc"}),/invalid/);
      s.upsert({content:"雪豹数据",is_guardrail:true});
      s.upsert({content:"雪豹数据",session_id:"scoped-task:x"});
      assert.equal(find(s,"雪豹").hits.length,1);
      assert.throws(()=>read(s,"other",{around:first.node}),/conflict/);
      if(encrypted)assert.equal(s.store.db.prepare("SELECT COUNT(*) FROM memory_nodes WHERE content LIKE '%雪豹%'").pluck().get(),0);
    }finally{s.close();}
  });
}

test("source tokens are opaque, stable across retries, stale after a correction and verified against the approved session and revision",async()=>{
  const s=new MemoryService({dbPath:":memory:"});
  try{
    const original="订单服务的请求超时是30秒。",content="更正：订单服务的请求超时改为90秒。";
    const id=randomUUID();
    runStudio(s,{action:"start",id,request:randomUUID(),title:"private project",lines:[{text:original,author:"codex"}]});
    const m=read(s,id)[0],refs=[{node:m.id,revision:m.revision}];
    const trace={id,action:"trace",refs};
    const {origins}=runStudio(s,trace) as {origins:string[]};
    assert.match(origins[0],/^[a-f0-9]{64}$/);
    const check=()=>runStudio(s,{action:"checkCopy",origin:origins[0]});
    assert.deepEqual(check(),{status:"current"});
    assert.deepEqual(runStudio(s,trace),{origins});
    assert.throws(()=>runStudio(s,{...trace,id:"wrong"}),/conflict/);
    assert.throws(()=>runStudio(s,{...trace,refs:[{node:m.id,revision:99}]}),/conflict/);
    assert.equal(correctionCandidate(content,[m])?.id,m.id);
    assert.equal(correctionCandidate("更正：备份窗口提前一天。",[m]),undefined);
    assert.equal(correctionCandidate("临时测试时订单服务的请求超时是60秒。",[m]),undefined);
    await delay(10);
    runStudio(s,{id,action:"correct",node:m.id,original,content});
    assert.deepEqual(check(),{status:"changed"});
    assert.throws(()=>runStudio(s,trace),/conflict/);
  }finally{s.close();}
});
