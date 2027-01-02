/**
 * Reproducible heuristic checks. No client identity, cloud API, LLM, embedding
 * weights or worker pool. Ranking, answerability and compiled evidence are
 * checked independently. Passing these tests says nothing about model adoption.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { context, search, write } from "../src/mcp/handlers.js";

const start = Date.parse("2026-01-05T12:00:00Z");
const change = Date.parse("2026-01-12T12:00:00Z");
const today = Date.parse("2026-01-19T12:00:00Z");
const iso = (at:number) => new Date(at).toISOString();

const updates = [
  ["订单服务的请求超时是30 秒。","更正：订单服务的请求超时改为90 秒。","订单服务的请求超时现在是多少？"],
  ["云雀项目的上线日期是三月五日。","更正：云雀项目的上线日期改为三月十二日。","云雀项目的上线日期定在什么时候？"],
  ["小程序的默认主题是浅色。","更正：小程序的默认主题改为深色。","小程序的默认主题是什么？"],
  ["零售仓库的备份时间是凌晨一点。","更正：零售仓库的备份时间改为凌晨四点。","零售仓库的备份时间几点？"],
  ["海棠计划的负责人是小周。","更正：海棠计划的负责人改为小林。","海棠计划的负责人是谁？"],
  ["客服后台的重试次数是三次。","更正：客服后台的重试次数改为五次。","客服后台的重试次数是多少？"],
  ["Atlas's port is 8001.","Atlas's port is 9021.","What is Atlas's current port?"],
  ["Meridian's owner is Jamie.","Meridian's owner is Sam.","What is Meridian's owner?"],
  ["Pinetree's region is Dublin.","Pinetree's region is Paris.","What is Pinetree's region?"],
  ["Pixel 服务的 API 端口是 8070。","Pixel 服务的 API 端口是 9080。","Pixel 服务的 API 端口现在是多少？"],
  ["Nebula 项目的负责人是 Kira。","Nebula 项目的负责人是 Sofia。","Nebula 项目的负责人目前是谁？"],
  ["Aurora 的缓存 TTL 是 10 秒。","Aurora 的缓存 TTL 是 30 秒。","Aurora 的缓存 TTL 当前是多少？"],
] as const;

function namedStore() {
  const s = new MemoryService({ dbPath: ":memory:" });
  updates.forEach(([before,after],i) => {
    const session_id = "thread-" + i;
    s.pinClock(start);
    s.upsert({ id:"old-" + i, content:before, session_id, source:"USER_STATED" });
    s.pinClock(change);
    s.upsert({ id:"new-" + i, content:after, session_id, source:"USER_STATED", replaces:["old-" + i] });
  });
  s.pinClock(today);
  return s;
}
async function probe(service:MemoryService, query:string, options:object={}) {
  const env = { service, now:today };
  const input = { query, top_k:5, ...options };
  const result = await search(input, env);
  const compiled = await context({ ...input, max_tokens:800 }, env);
  const ranked = result.ranked as { id:string;content:string }[];
  const report = result.answerability as { verdict:string;summary:string };
  const blocks = compiled.blocks as { items:{ id:string;content:string }[] }[];
  return { ranked, ...report, items:blocks.flatMap(b=>b.items), text:String(compiled.context) };
}

for (const scoped of [false,true]) {
  for (const [phase,at,prefix] of [["current",undefined,"new-"],["one week before the change",start,"old-"]] as const) {
    test("12 updates, " + phase + (scoped ? ", session-scoped" : ", unscoped"), async t=>{
      const s = namedStore();
      t.after(()=>s.close());
      const failures:string[] = [];
      for (const [i,[before,after,query]] of updates.entries()) {
        const hit = await probe(s,query,{...(scoped?{session_id:"thread-"+i}:{}),...(at?{as_of:iso(at)}:{})});
        const answer = at ? before : after;
        const forbidden = at ? after : before;
        if (hit.ranked[0]?.id!==prefix+i || hit.ranked[0]?.content!==answer) failures.push(query+" rank");
        if (hit.verdict!=="ANSWERABLE") failures.push(query+" "+hit.verdict);
        if (!hit.items.some(x=>x.id===prefix+i && x.content===answer) || !hit.text.includes(answer)) failures.push(query+" missing context");
        if (hit.text.includes(forbidden) || hit.ranked.some(x=>x.content===forbidden)) failures.push(query+" wrong version");
      }
      assert.deepEqual(failures,[]);
    });
  }
}

test("time modifiers, punctuation, wording and aliases of the same value",async t=>{
  const s = namedStore();
  t.after(()=>s.close());
  const failures:string[]=[];
  for (const [i,query] of [
    [0,"订单服务的请求超时当前是多少？"],[0,"现在，订单服务的请求超时是多少？"],
    [0,"订单服务要等几秒才算请求超时？"],[4,"谁负责海棠计划？"],
    [9,"Ｐｉｘｅｌ 服务的 API 端口是多少?"],[10,"Nebula 项目的当前负责人是谁？"],
    [8,"What is Pinetree’s latest region?"],
  ] as const) {
    const hit = await probe(s,query);
    if(hit.ranked[0]?.id!=="new-"+i)failures.push(query+" rank");
    if(!hit.items.some(x=>x.id==="new-"+i))failures.push(query+" context");
    if(hit.verdict!=="ANSWERABLE")failures.push(query+" "+hit.verdict);
  }
  s.upsert({ id:"same", content:"订单服务的请求超时是90000 毫秒。", source:"USER_STATED" });
  assert.doesNotMatch((await probe(s,updates[0][2])).summary,/clarification/);
  assert.deepEqual(failures,[]);
});

test("an unrelated or incomplete record is insufficient, even with subject and attribute matches in separate hits",async t=>{
  const s = namedStore();
  t.after(()=>s.close());
  s.upsert({ id:"unknown", content:"Sirius's owner is unknown." });
  s.upsert({ id:"negated", content:"南方仓库的负责人不是赵丹。" });
  s.upsert({ id:"undecided", content:"Breeze 项目的负责人是待定。" });
  const failures:string[]=[];
  for(const query of [
    "订单服务的内存配额现在是多少？","彩虹计划的负责人是谁？","云雀项目的负责人是谁？",
    "海棠计划的上线日期定在什么时候？","云雀项目的备份时间几点？","客服后台的请求超时是多少？",
    "What is Atlas's region?","What is Sirius's owner?","What is Andromeda's latest port?",
    "Atlas 服务的 API 端口是多少？","南方仓库的负责人是谁？","Breeze 项目的负责人是谁？",
  ]) {
    const hit=await probe(s,query);
    if(hit.verdict!=="INSUFFICIENT")failures.push(query+" "+hit.verdict);
  }
  assert.deepEqual(failures,[]);
});

test("two live values for the same requested property prompt clarification, with both sources still visible",async t=>{
  const s = namedStore();
  t.after(()=>s.close());
  const failures:string[]=[];
  for(const [i,alternative] of [
    [4,"海棠计划的负责人是小周。"],[6,"Atlas's port is 1103."],[10,"Nebula 项目的负责人是 Chandler。"]
  ] as const){
    const id="alternative-"+i;
    s.upsert({id,content:alternative,source:"USER_STATED",session_id:"external"});
    const hit=await probe(s,updates[i][2]);
    if(hit.verdict!=="WEAK" || !hit.summary.includes("clarification"))failures.push(updates[i][2]+" "+hit.verdict);
    for(const evidence of [id,"new-"+i]){
      assert.ok(hit.ranked.some(x=>x.id===evidence),evidence);
      assert.ok(hit.items.some(x=>x.id===evidence),evidence);
    }
    const scoped=await probe(s,updates[i][2],{session_id:"thread-"+i});
    assert.equal(scoped.verdict,"ANSWERABLE");
    assert.ok(!scoped.text.includes(alternative));
  }
  assert.deepEqual(failures,[]);
});

test("same project name in different sessions and stores never crosses a chosen scope",async t=>{
  const a = namedStore(), b = namedStore();
  t.after(()=>{a.close();b.close();});
  for(const [service,namespace] of [[a,"north"],[b,"south"]] as const){
    for(const session_id of ["review","design"])service.upsert({
      id:namespace+"-"+session_id, session_id, content:"芙蓉项目的负责人是"+namespace+"-"+session_id+"。",
    });
  }
  for(const [service,namespace] of [[a,"north"],[b,"south"]] as const){
    for(const session_id of ["review","design"]){
      const result=await probe(service,"芙蓉项目的负责人是谁？",{session_id});
      assert.deepEqual(result.ranked.map(row=>row.id),[namespace+"-"+session_id]);
      assert.deepEqual(result.items.map(row=>row.id),[namespace+"-"+session_id]);
    }
    const missing=await probe(service,"芙蓉项目的负责人是谁？",{session_id:"other"});
    assert.deepEqual(missing.ranked,[]);assert.deepEqual(missing.items,[]);
    assert.equal(missing.verdict,"INSUFFICIENT");
  }
});

test("scheduled change starts and exclusive expiry ends exactly at the requested instant",async t=>{
  const service = new MemoryService({ dbPath:":memory:" });
  t.after(()=>service.close());
  service.pinClock(start);
  service.upsert({id:"v1",content:"星港的请求超时是10秒。",source:"USER_STATED"});
  service.pinClock(change);
  service.upsert({id:"v2",content:"星港的请求超时是45秒。",source:"USER_STATED",
    valid_from:iso(today),valid_to:iso(today+60000),replaces:["v1"]});
  for(const mode of ["auto","routed","graph","lexical"]){
    for(const [as_of,expected] of [[today-1,"v1"],[today,"v2"],[today+59999,"v2"],[today+60000,null]] as const){
      const hit=await probe(service,"星港的请求超时是多少？",{mode,as_of:iso(as_of)});
      assert.deepEqual(hit.ranked.map(x=>x.id),expected?[expected]:[],mode+" search "+as_of);
      assert.deepEqual(hit.items.map(x=>x.id),expected?[expected]:[],mode+" context "+as_of);
      if(!expected)assert.equal(hit.verdict,"INSUFFICIENT");
    }
  }
});

test("a handoff follows the shared topic across two sessions, ignoring an unrelated project",async t=>{
  const service = new MemoryService({ dbPath:":memory:" });
  t.after(()=>service.close());
  service.pinClock(start);
  const notes = [
    ["plan", "reviewer", "鹭岛项目的发布负责人是林秋。"],
    ["ops", "operator", "鹭岛项目的发布窗口是周三。"],
    ["other", "operator", "鹭岛项目的发布窗口是周六。"],
  ];
  const ids:string[]=[];
  for(const [key,session_id,content] of notes) {
    const receipt=await write({session_id,topic:key==="other"?"private":"shared",content},{service,now:start});
    ids.push(String(receipt.id));
  }
  service.pinClock(today);
  const hit=await probe(service,"鹭岛项目的发布负责人和发布窗口",{topic:"shared"});
  assert.deepEqual(new Set(hit.ranked.map(r=>r.id)),new Set(ids.slice(0,2)));
  assert.deepEqual(new Set(hit.items.map(r=>r.id)),new Set(ids.slice(0,2)));
  assert.match(hit.text,/林秋/);
  assert.match(hit.text,/周三/);
  assert.doesNotMatch(hit.text,/周六/);
});

test("opposite claims about the same value require a check, equivalent durations and unrelated denials do not",async t=>{
  const s = new MemoryService({dbPath:":memory:"});
  t.after(()=>s.close());
  s.pinClock(start);
  for(const [query,subject,positive,equal,otherDenied,sameDenied] of [
    ["What is DBAPI's timeout now?", "DBAPI's timeout"," is 2 seconds"," is 2000 ms"," is not 3 seconds"," is not 2000 ms"],
    ["旅鸟的响应时间目前是多少？","旅鸟的响应时间","是2秒","为2000毫秒","不是3秒","不是2000毫秒"],
  ]){
    const session_id = subject;
    const add = (value:string) => s.upsert({session_id,content:subject+value,source:"USER_STATED"});
    add(positive);
    assert.equal((await probe(s,query,{session_id})).verdict,"ANSWERABLE");
    add(equal);
    add(otherDenied);
    assert.doesNotMatch((await probe(s,query,{session_id})).summary,/clarification/);
    add(sameDenied);
    assert.match((await probe(s,query,{session_id})).summary,/clarification/);
  }
});

test("the user's original question is not evidence of the answer", async t=>{
  const s = new MemoryService({ dbPath:":memory:" });
  t.after(()=>s.close());
  s.pinClock(start);
  for(const [query,answer] of [
    ["夏谷项目的负责人是谁？","夏谷项目的负责人是蓝柏。"],
    ["What is Astoria's port?","Astoria's port is 9020."],
  ]){
    const session_id=query;
    s.upsert({session_id,content:query,source:"USER_STATED"});
    const echo=await probe(s,query,{session_id});
    assert.equal(echo.ranked[0].content,query);
    assert.equal(echo.verdict,"INSUFFICIENT");
    s.upsert({session_id,content:answer,source:"USER_STATED"});
    const resolved=await probe(s,query,{session_id});
    assert.notEqual(resolved.verdict,"INSUFFICIENT");
    assert.ok(resolved.items.some(row=>row.content===answer));
  }
});

test("an unrelated, nonempty library without matching terms returns no facts or compiled context",async t=>{
  const s = new MemoryService({dbPath:":memory:"});
  t.after(()=>s.close());
  s.pinClock(start);
  s.upsert({ content:"钉鞋和橘色风筝。", session_id:"a" });
  s.upsert({ content:"Green starfish were spotted.", session_id:"b" });
  for(const mode of ["auto","blended","routed","lexical","graph","semantic"]){
    for(const query of ["WindsongBeacon","彩虹计划的负责人是谁？"]){
      const hit = await probe(s,query,{mode});
      assert.equal(hit.verdict,"INSUFFICIENT");
      assert.deepEqual(hit.ranked,[]);
      assert.deepEqual(hit.items,[]);
      assert.equal(hit.text,"");
    }
  }
});
