import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {MemoryService} from "../src/storage/service.js";
import {copyDatabase,inspectDatabase} from "../src/storage/maintenance.js";
import {resolveEncryption,ENCRYPTION_IMPLIED_OPTIONS} from "../src/storage/encryption-policy.js";

test("sealing an indexed legacy store preserves old plain facts and never reindexes new sealed text into FTS",async()=>{
  const root=mkdtempSync(join(tmpdir(),"legacy-fts-"));
  const dbPath=join(root,"library.db"),backup=join(root,"backup.db");
  const options={dbPath,encryptionKey:Buffer.alloc(32,7),...ENCRYPTION_IMPLIED_OPTIONS};
  let service=new MemoryService({dbPath});
  try{
    service.upsert({id:"legacy",content:"Earlier notes"});
    service.upsert({id:"revised",content:"Previous version"});
    service.upsert({id:"same",content:"Rewritten unchanged"});
    service.close();service=new MemoryService(options);
    service.upsert({id:"new",content:"New confidential work"});
    service.upsert({id:"revised",content:"Modified confidential work"});
    service.upsert({id:"same",content:"Rewritten unchanged"});
    const verify=()=>{
      const {store}=service;
      const indexed=store.db.prepare("SELECT id,content FROM memory_fts ORDER BY id").all();
      assert.deepEqual(indexed,[
        {id:"legacy",content:"Earlier notes"},{id:"new",content:""},{id:"revised",content:""},{id:"same",content:""},
      ]);
      assert.deepEqual(store.ftsSearch("confidential"),[]);
      assert.equal(store.ftsSearch("earlier")[0].id,"legacy");
      assert.equal(store.getNode("new")?.content,"New confidential work");
      assert.equal(store.getNode("revised")?.content,"Modified confidential work");
      assert.equal(store.getNode("same")?.content,"Rewritten unchanged");
    };
    verify();
    assert.deepEqual(inspectDatabase(dbPath).issues,[]);
    assert.equal(service.store.reindex(),4);
    verify();
    assert.deepEqual(inspectDatabase(dbPath).issues,[]);
    await copyDatabase(dbPath,backup);
    service.close();service=new MemoryService({...options,dbPath:backup,readonly:true});
    assert.deepEqual(inspectDatabase(backup).issues,[]);
    verify();
  }finally{
    service.close();rmSync(root,{recursive:true,force:true,maxRetries:6});
  }
});

test("a read-only MCP startup never creates a missing key or database",()=>{
  const root=mkdtempSync(join(tmpdir(),"mcp-readonly-"));
  try{
    const dbPath=join(root,"store.db"),keyPath=join(root,"key","memory.key");
    const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("CORTEXDB_"))) as NodeJS.ProcessEnv;
    Object.assign(env,{HOME:root,USERPROFILE:root,CORTEXDB_PATH:dbPath,CORTEXDB_KEY_FILE:keyPath,CORTEXDB_READ_ONLY:"1"});
    const entry=fileURLToPath(new URL("../src/mcp/server.ts",import.meta.url));
    const result=spawnSync(process.execPath,["--import",import.meta.resolve("tsx"),entry],{
      env,cwd:root,encoding:"utf8",timeout:30000,
    });
    assert.equal(result.status,1,result.stderr);
    assert.match(result.stderr,/key could not be read/);
    assert.equal(existsSync(dbPath),false);
    assert.equal(existsSync(join(root,"key")),false);
    const writable=resolveEncryption(dbPath,{env});
    assert.equal(writable.created,true);
    const read=resolveEncryption(dbPath,{env,create:false});
    assert.equal(read.created,false);
    assert.deepEqual(read.key,writable.key);
  }finally{
    rmSync(root,{recursive:true,force:true,maxRetries:6});
  }
});
