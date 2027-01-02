import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";

test("a second disk writer waits through a 5.6s lock and replays the request only once", {timeout:30000}, async () => {
  const directory = mkdtempSync(join(tmpdir(),"cortexdb-writer-"));
  const dbPath = join(directory,"shared.db");
  const service = new MemoryService({dbPath});
  // The lock holder must be independent of the synchronous writer's event loop.
  const locker = spawn(process.execPath, ["--input-type=module", "-e", `
    import Database from "better-sqlite3";
    const db=new Database(process.argv[1],{fileMustExist:true});
    db.exec("BEGIN IMMEDIATE");
    process.stdout.write("locked");
    setTimeout(()=>{db.exec("COMMIT");db.close()},5600);
  `,dbPath], {stdio:["ignore","pipe","inherit"], windowsHide:true});
  const closed=once(locker,"close");
  try {
    assert.equal(service.store.db.pragma("busy_timeout",{simple:true}),10000);
    const signal=await Promise.race([once(locker.stdout,"data"),closed]);
    assert.equal(String(signal[0]),"locked");
    const input={content:"A single decision for the shared project.",request_id:"shared-delay"};
    const first=service.upsert(input);
    const replay=service.upsert(input);
    assert.equal(first.node.id,replay.node.id);
    assert.equal(replay.replayed,true);
    assert.equal(service.stats().commits,1);
    assert.equal(service.store.db.pragma("quick_check",{simple:true}),"ok");
    assert.equal((await closed)[0],0);
  } finally {
    if(locker.exitCode===null && !locker.signalCode)locker.kill();
    await closed;
    service.close();
    rmSync(directory,{recursive:true,force:true,maxRetries:3});
  }
});

test("after a busy writer and a lost acknowledgment, keyed strict revisions reconcile once per chain",()=>{
  const dir=mkdtempSync(join(tmpdir(),"cortexdb-reconcile-"));
  const dbPath=join(dir,"replay.db");
  const owner=new MemoryService({dbPath});
  const other=new MemoryService({dbPath});
  try{
    const seeds=Array.from({length:4},(_,i)=>owner.upsert({id:"seed"+i,topic:"chain"+i,
      content:"First value "+i,valid_from:"2020-01-01T00:00:00.000Z",request_id:"seed:"+i}));
    const payloads=seeds.map((seed,i)=>({topic:"chain"+i,content:"Revision "+i,
      request_id:"revision:"+i,strict_replaces:true,replaces:[seed.node.id]}));
    // These three committed before the caller lost the responses. The fourth
    // cannot acquire the transaction while another connection owns the lock.
    const ids=payloads.slice(1).map(input=>owner.upsert(input).node.id);
    other.store.db.pragma("busy_timeout=30");
    owner.store.db.exec("BEGIN IMMEDIATE");
    try{
      assert.throws(()=>other.upsert(payloads[0]),{code:"SQLITE_BUSY"});
    }finally{owner.store.db.exec("ROLLBACK");}
    assert.equal(other.stats().commits,7);
    assert.equal(other.store.db.prepare("SELECT count(*) FROM memory_write_requests").pluck().get(),7);
    const outcomes=payloads.map(input=>other.upsert(input));
    assert.deepEqual(outcomes.slice(1).map(row=>row.node.id),ids);
    assert.deepEqual(outcomes.map(row=>!!row.replayed),[false,true,true,true]);
    for(const [i,input] of payloads.entries()){
      assert.equal(owner.upsert(input).node.id,outcomes[i].node.id);
      assert.throws(()=>owner.upsert({...input,request_id:"competitor:"+i}),/already invalidated/);
    }
    assert.equal(owner.stats().commits,8);
    assert.equal(owner.store.db.prepare("SELECT count(*) FROM memory_write_requests").pluck().get(),8);
    assert.equal(owner.store.db.prepare("SELECT count(*) FROM memory_nodes WHERE invalidated_at IS NULL").pluck().get(),4);
    assert.equal(owner.store.db.pragma("quick_check",{simple:true}),"ok");
  }finally{
    other.close();owner.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:5});
  }
});
