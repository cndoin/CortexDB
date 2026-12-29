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
