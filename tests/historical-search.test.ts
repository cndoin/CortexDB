import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HANDLERS } from "../src/mcp/handlers.js";
import { MemoryService } from "../src/storage/service.js";

const jan = Date.parse("2026-01-01T00:00:00Z");
const feb = Date.parse("2026-02-01T00:00:00Z");
const march = Date.parse("2026-03-01T00:00:00Z");

test("explicit as_of can recover a genuinely closed validity version through all supported lexical/graph modes after reopen", async () => {
  const dir=mkdtempSync(join(tmpdir(),"cortex-history-search-"));
  const path=join(dir,"memory.db");
  let service=new MemoryService({dbPath:path});
  try {
    service.pinClock(jan);
    const old=service.upsert({content:"billing timeout budget is thirty seconds",source:"USER_STATED"}).node;
    service.pinClock(feb);
    const latest=service.upsert({content:"billing timeout budget is ninety seconds", source:"USER_STATED",replaces:[old.id]}).node;
    // A same-time correction closes only the transaction interval, never a
    // positive-duration validity interval; do not resurrect this version.
    const mistaken=service.upsert({content:"billing timeout budget is five years",source:"USER_STATED"}).node;
    service.upsert({content:"billing timeout budget is ninety seconds confirmed",source:"USER_STATED",replaces:[mistaken.id]});
    service.close();
    service=new MemoryService({dbPath:path});
    service.pinClock(march);
    assert.equal(service.indexed.nodes.get(old.id)?.valid_to,new Date(feb).toISOString());
    assert.equal(service.indexed.nodes.get(mistaken.id)?.valid_to,null);
    const query="billing timeout budget";
    for(const mode of ["auto","blended","routed","lexical","graph","hybrid"]){
      const before=await HANDLERS.memory_search({query,mode,as_of:jan+1}, {service,now:march});
      const ids=(before.ranked as Array<{id:string}>).map(x=>x.id);
      assert.ok(ids.includes(old.id),mode+" lost the historical fact");
      assert.ok(!ids.includes(latest.id),mode+" leaks the next version");
      assert.ok(!ids.includes(mistaken.id),mode+" resurrects transaction-only correction");
      const after=await HANDLERS.memory_search({query,mode,as_of:feb}, {service,now:march});
      const afterIds=(after.ranked as Array<{id:string}>).map(x=>x.id);
      assert.ok(!afterIds.includes(old.id),mode+" violates half-open end");
      assert.ok(afterIds.includes(latest.id),mode+" lost replacement");
      assert.ok(!afterIds.includes(mistaken.id),mode+" resurrects transaction-only correction at boundary");
    }
    // Returned node data retains genuine timestamps (view projection is not persisted).
    const result=await service.queryAsync(query,{now:march,asOf:jan+1});
    assert.equal(result.ranked.find(x=>x.node.id===old.id)?.node.valid_to,new Date(feb).toISOString());
    assert.ok(result.ranked.find(x=>x.node.id===old.id)?.node.invalidated_at);
  } finally {
    service.close();rmSync(dir,{recursive:true,force:true});
  }
});

test("historical context contains historical facts and only today's trusted constraints", async ()=>{
  const service=new MemoryService({dbPath:":memory:"});
  try {
    service.pinClock(jan);
    const old=service.upsert({content:"billing timeout is thirty seconds",source:"USER_STATED"}).node;
    const oldRule=service.upsert({content:"Never send a billing report without a review",source:"USER_STATED",is_guardrail:true}).node;
    service.pinClock(feb);
    const latest=service.upsert({content:"billing timeout is ninety seconds",source:"USER_STATED",replaces:[old.id]}).node;
    service.bulkInvalidate([{ id: oldRule.id, at: new Date(feb).toISOString() }]);
    const currentRule=service.upsert({content:"Never disclose private credentials to other parties",source:"USER_STATED",is_guardrail:true}).node;
    service.pinClock(march);
    for(const mode of ["auto","blended","routed","graph"]){
      const context=await HANDLERS.memory_context({query:"billing timeout",mode,as_of:jan+1,max_tokens:5000}, {service,now:march});
      const blocks=context.blocks as Array<{kind:string;items:Array<{id:string}>}>;
      const ids=blocks.flatMap(b=>b.items.map(i=>i.id));
      assert.ok(ids.includes(old.id),mode+" lost historical fact");
      assert.ok(!ids.includes(latest.id),mode+" leaks future fact");
      const rules=blocks.find(b=>b.kind==="CRITICAL_CONSTRAINTS")!.items.map(i=>i.id);
      assert.ok(rules.includes(currentRule.id),mode+" lost current rule");
      assert.ok(!rules.includes(oldRule.id),mode+" revives historical rule");
    }
  } finally { service.close(); }
});

test("historical answerability excludes future vocabulary from coverage", async () => {
  const service=new MemoryService({dbPath:":memory:"});
  try {
    service.pinClock(jan);
    service.upsert({content:"billing timeout thirty seconds",source:"USER_STATED"});
    service.pinClock(feb);
    service.upsert({content:"billing timeout zirconium project rollout",source:"USER_STATED"});
    service.pinClock(march);
    for(const mode of ["auto","blended","routed","graph"]){
      const response=await HANDLERS.memory_search({query:"billing timeout zirconium",mode,as_of:jan+1},{service,now:march});
      const verdict=response.answerability as {missing_terms:string[]};
      assert.ok(verdict.missing_terms.includes("zirconium"),mode+" wrongly treats future vocabulary as evidence");
    }
  } finally {service.close();}
});

test("default auto recovers old vocabulary through a long replacement chain after reopen", async () => {
  const dir=mkdtempSync(join(tmpdir(),"cortex-old-vocab-"));
  const filename=join(dir,"memory.db");
  let service=new MemoryService({dbPath:filename});
  try {
    service.pinClock(jan);
    let old=service.upsert({content:"events bucket archive store",source:"USER_STATED"}).node;
    const retired=[old.id];
    for(const word of ["granite","marble","onyx","opal","alabaster","basalt","zircon","cobalt","turquoise","amber","jade"]){
      old=service.upsert({content:"current location marker "+word,source:"USER_STATED",replaces:[old.id]}).node;
      if(word!=="jade") retired.push(old.id);
    }
    const destination=old.id;
    service.close();service=new MemoryService({dbPath:filename});service.pinClock(march);
    const exact=await HANDLERS.memory_search({query:"events bucket archive store",top_k:5},{service,now:march});
    assert.ok((exact.ranked as Array<{id:string}>).some(hit=>hit.id===destination),"auto misses terminal");
    assert.ok(!(exact.ranked as Array<{id:string}>).some(hit=>retired.includes(hit.id)),"auto leaks a retired version");
    assert.ok((exact.route as {paths:string[]}).paths.includes("redirect"));
    const unknown=await HANDLERS.memory_search({query:"qwertyxyz pppzzznonexistent"},{service,now:march});
    assert.equal((unknown.ranked as unknown[]).length,0);
    assert.ok(!(unknown.route as {paths:string[]}).paths.includes("redirect"),"no unsupported fallback for OOV query");
  } finally {service.close();rmSync(dir,{recursive:true,force:true});}
});
