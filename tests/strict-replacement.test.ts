import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryService } from "../src/storage/service.js";
import { write } from "../src/mcp/handlers.js";

const NOW=Date.parse("2026-12-27T12:00:00.000Z");
const iso=(n:number)=>new Date(n).toISOString();

test("strict correction rejects missing, inactive, archived, bounded or future targets atomically",t=>{
  const s=new MemoryService({dbPath:":memory:"});
  t.after(()=>s.close());
  s.pinClock(NOW-2000);
  s.upsert({id:"live", content:"Live fact"});
  s.upsert({id:"bounded", content:"Bounded fact", valid_to:iso(NOW+60000)});
  s.upsert({id:"future",content:"Future fact",valid_from:iso(NOW+60000)});
  s.upsert({id:"archived",content:"Archived fact"});
  s.upsert({id:"inactive",content:"Inactive fact"});
  s.store.setArchived("archived",iso(NOW-1000));
  s.bulkInvalidate([{id:"inactive",at:iso(NOW-1000)}]);
  s.pinClock(NOW);
  const before=s.stats();
  for(const [replace,pattern] of [
    ["missing",/not found/],["inactive",/already invalidated/],["archived",/archived/],
    ["bounded",/already bounded/],["future",/not current/],
  ] as const) {
    assert.throws(()=>s.upsert({content:"Corrected fact",replaces:["live",replace],strict_replaces:true}),pattern);
    assert.deepEqual(s.stats(),before);
    assert.equal(s.store.getNode("live")?.invalidated_at,null);
  }
  for(const replaces of [[],["live","live"]]) {
    assert.throws(()=>s.upsert({content:"Correction",replaces,strict_replaces:true}),/distinct/);
  }
  assert.throws(()=>s.upsert({content:"Correction",replaces:["live"],strict_replaces:true,valid_from:iso(NOW+1)}),/current open successor/);
  assert.deepEqual(s.stats(),before);
});

test("two service connections cannot both win a strict correction, while an idempotent retry still works",t=>{
  const dir=mkdtempSync(join(tmpdir(),"strict-replace-"));
  const db=join(dir,"db.sqlite");
  const a=new MemoryService({dbPath:db}), b=new MemoryService({dbPath:db});
  t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
  a.pinClock(NOW-5000);
  a.upsert({id:"before",content:"Original fact"});
  // Both connections observed the same predecessor before either write.
  assert.equal(b.store.getNode("before")?.invalidated_at,null);
  a.pinClock(NOW);b.pinClock(NOW);
  const first=a.upsert({request_id:"correction-1",content:"First correction",replaces:["before"],strict_replaces:true});
  const stats=a.stats();
  assert.deepEqual(first.replacement_outcomes,[{id:"before",status:"superseded"}]);
  assert.throws(()=>b.upsert({request_id:"correction-2",content:"Second correction",replaces:["before"],strict_replaces:true}),/already invalidated/);
  assert.deepEqual(b.stats(),stats);
  const replay=b.upsert({request_id:"correction-1",content:"First correction",replaces:["before"],strict_replaces:true});
  assert.deepEqual(replay.commit,first.commit);
  assert.deepEqual(replay.replacement_outcomes,first.replacement_outcomes);
  assert.throws(()=>b.upsert({request_id:"correction-1",content:"First correction",replaces:["before"]}),/different input/);
  assert.deepEqual(a.stats(),stats);
});

test("legacy replacements preserve history branches and accurately report every requested outcome",async t=>{
  const s=new MemoryService({dbPath:":memory:"});
  t.after(()=>s.close());
  s.pinClock(NOW-3000);
  s.upsert({id:"predecessor",content:"Before"});
  s.pinClock(NOW-2000);
  s.upsert({id:"first",content:"First successor",replaces:["predecessor"]});
  s.pinClock(NOW);
  const result=await write({content:"Parallel history branch",replaces:["predecessor","unknown"],request_id:"legacy-branch"},{service:s,now:NOW}) as Record<string,unknown>;
  assert.deepEqual(result.superseded,[]);
  assert.deepEqual(result.replacement_outcomes,[{id:"predecessor",status:"historical_link"},{id:"unknown",status:"not_found"}]);
  const replay=await write({content:"Parallel history branch",replaces:["predecessor","unknown"],request_id:"legacy-branch"},{service:s,now:NOW});
  assert.deepEqual(replay,result);
  const before=s.stats();
  await assert.rejects(write({content:"Strict failure",replaces:["unknown"],strict_replaces:true},{service:s,now:NOW}),/not found/);
  await assert.rejects(write({content:"Malformed strict",strict_replaces:"true"},{service:s,now:NOW}),/boolean/);
  assert.deepEqual(s.stats(),before);
});
