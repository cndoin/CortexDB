import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {MemoryService} from "../src/storage/service.js";
import {STUDIO_SCHEMA} from "../src/storage/studio-schema.js";
import {inventoryPage} from "../app/lib/inspector-inventory.js";
import {readGraphPage} from "../app/lib/graph-page.js";
import {GET as graph} from "../app/api/graph/route.js";
import {GET as memories} from "../app/api/memories/route.js";
import {runStudio} from "../app/lib/studio-library.js";

const past="2021-01-01T00:00:00.000Z",later="2022-01-01T00:00:00.000Z",tomorrow="2099-01-01T00:00:00.000Z";
function create(){
  return new MemoryService({dbPath:":memory:",redactLedgerContent:true,fullTextIndex:false,encryptionKey:Buffer.alloc(32,7)});
}
test("Filters and aggregates cover every incident relationship, even beyond the first page",()=>{
  const s=create();
  try{
    s.bulkLoad(Array.from({length:94},(_,index)=>({
      id:"n"+index,content:"讨论工作 "+index,valid_from:index===90?tomorrow:index===91?later:past,
      ...(index===89?{valid_to:later}:{}),session_id:index===88?"quiet":"test"
    })));
    s.bulkLink(Array.from({length:93},(_,i)=>i>=90?
      {from:"n"+(i+1),to:"n0",kind:"SUPPORTS" as const}:
      {from:"n0",to:"n"+(i+1),kind:"CAUSED_BY" as const}));
    s.store.setArchived("n87",later);
    s.bulkInvalidate([{id:"n86",at:later}]);
    s.store.db.exec(STUDIO_SCHEMA);
    s.store.db.prepare("INSERT INTO studio_paused VALUES(?,?)").run("quiet",later);
    const initial=inventoryPage(s,"preview",0,"");
    assert.equal(initial.page.moreEdges,true);assert.equal(initial.edges.length,40);assert.equal(initial.nodes.length,41);
    const filtered=readGraphPage(s.store,"n0",null,0,{direction:"in",kind:"SUPPORTS",state:"current",year:"2022"});
    assert.equal(filtered?.counts?.total,93);assert.equal(filtered?.counts?.matching,1);
    assert.equal(filtered?.edges?.length,1);assert.equal(filtered?.neighbours?.[0].content,"讨论工作 91");
    assert.deepEqual({...filtered?.counts?.state},{current:88,archived:1,invalidated:1,paused:1,expired:1,future:1});
    assert.equal(readGraphPage(s.store,"n0",null,0,{state:"paused"})?.neighbours?.[0].id,"n88");
    const second=readGraphPage(s.store,"n0",null,40,{state:"current"});
    assert.equal(second?.edges?.length,40);assert.equal(second?.next,80);
    assert.equal(readGraphPage(s.store,"n0",null,80,{state:"current"})?.edges?.length,8);
    assert.equal(readGraphPage(s.store,"n0",null,0,{state:"future",direction:"in"})?.counts?.matching,0);
    for(const query of ["kind=SUPPORTS","focus=n0&kind=bogus","focus=n0&direction=out&direction=in",
      "focus=n0&year=23","focus=n0&state=other","focus=n0&after=n0"]){
      assert.equal(graph(new Request("http://localhost/api/graph?"+query)).status,400);
    }
  }finally{s.close();}
});

test("Encrypted timeline pagination and sparse searches never serialize a whole library or skip a match",async()=>{
  const s=create(),g=globalThis as typeof globalThis&{__cortexService?:MemoryService};
  const previous=g.__cortexService;g.__cortexService=s;
  try{
    s.bulkLoad(Array.from({length:5058},(_,i)=>({id:"id-"+i,valid_from:past,topic:"topic",
      content:(i===0?"唯一记录":"正文")+i+" "+("a".repeat(520))})));
    const preview=inventoryPage(s,"preview",0,"");
    assert.equal(preview.nodes.length,1);assert.equal(preview.nodes[0].content.length,500);
    assert.ok(Buffer.byteLength(JSON.stringify(preview))<4000);
    const timeline=inventoryPage(s,"timeline",0,"");
    assert.equal(timeline.nodes.length,50);assert.ok(timeline.nodes[0].content.length>520);
    assert.ok(timeline.page.next);
    const page=inventoryPage(s,"timeline",timeline.page.next,"");
    const ids=[...page.nodes,...timeline.nodes].map(n=>n.id);
    assert.equal(new Set(ids).size,100);
    const target=inventoryPage(s,"timeline",0,"id-0");
    assert.equal(target.nodes.length,1);assert.equal(target.nodes[0].id,"id-0");
    assert.ok(target.nodes[0].content.length>520);
    assert.deepEqual(inventoryPage(s,"timeline",target.page.next!,"id-0").nodes,[]);
    let search=inventoryPage(s,"timeline",0,"唯一记录");
    assert.equal(search.nodes.length,0);assert.ok(search.page.next);
    search=inventoryPage(s,"timeline",search.page.next,"唯一记录");
    assert.equal(search.nodes.length,1);assert.equal(search.nodes[0].id,"id-0");assert.equal(search.page.next,null);
    for(const [name,value] of [["X-Cortex-Cursor","-1"],["X-Cortex-Filter","%invalid"],["X-Cortex-Inventory","unknown"]]){
      const request=new Request("http://localhost/api/memories",{headers:{"X-Cortex-Inventory":"timeline",[name]:value}});
      assert.equal((await memories(request)).status,400);
    }
  }finally{g.__cortexService=previous;s.close();}
});

test("Graph evidence links only to the same conversation and resolves historical messages to the active version",async()=>{
  const s=create();
  try{
    const id=randomUUID(),original="Original planning note.";
    runStudio(s,{action:"start",id,request:randomUUID(),title:"Planning",lines:[{author:"codex",text:original}]});
    const node=String(s.store.db.prepare("SELECT id FROM memory_nodes").pluck().get());
    await new Promise(resolve=>setTimeout(resolve,10));
    const result=runStudio(s,{action:"correct",node,id,original,content:"Corrected planning note."}) as {id:string};
    const page=readGraphPage(s.store,result.id,null,0);
    assert.equal(page?.evidence?.previous,node);
    assert.equal(page?.evidence?.author,"me");
    assert.equal(page?.evidence?.originalAuthor,"codex");
    assert.ok(!JSON.stringify(page).includes(id));
    for(const value of [node,result.id])assert.deepEqual(runStudio(s,{action:"locate",node:value}),{node:result.id,id});
    assert.throws(()=>runStudio(s,{action:"locate",node:"missing"}),/missing/);
    s.store.setArchived(result.id,later);
    assert.throws(()=>runStudio(s,{action:"locate",node}),/missing/);
  }finally{s.close();}
});
