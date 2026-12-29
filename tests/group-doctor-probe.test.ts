import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { probeLauncher } from "../src/cli/doctor-probe.js";
import { MemoryService } from "../src/storage/service.js";
import type { ServerEntry } from "../src/cli/config-writer.js";

const compiled = fileURLToPath(new URL("../dist/mcp/server.js",import.meta.url));
const group = "group-alpha";
const fixture = async (body:(home:string,path:string,entry:ServerEntry)=>Promise<void>) => {
  const home=mkdtempSync(join(tmpdir(),"cortex-group-doctor-"));
  const relevant=(k:string)=>k.toUpperCase().startsWith("CORTEXDB_") ||
    ["HOME","USERPROFILE"].includes(k.toUpperCase());
  const saved=Object.fromEntries(Object.entries(process.env).filter(([k])=>relevant(k)));
  try {
    for(const k of Object.keys(process.env)) if(relevant(k)) delete process.env[k];
    process.env.HOME=home;process.env.USERPROFILE=home;
    assert.equal(homedir(),home);
    const path=join(home,".cortexdb","shared",group,"memory.db");
    const entry:ServerEntry={ command:process.execPath,args:[compiled],
      env:{CORTEXDB_PATH:path,CORTEXDB_AGENT_GROUP:group,CORTEXDB_TOOL_PROFILE:"core"} };
    await body(home,path,entry);
  } finally {
    for(const k of Object.keys(process.env)) if(relevant(k)) delete process.env[k];
    Object.assign(process.env,saved);
    rmSync(home,{recursive:true,force:true,maxRetries:10,retryDelay:100});
  }
};

test("named group compiled stdio read-only probe discovers exactly five tools without changing database bytes",{
  skip:!existsSync(compiled),
},async()=>fixture(async(_home,path,entry)=>{
  mkdirSync(dirname(path),{recursive:true});
  const service=new MemoryService({dbPath:path});service.close();
  const before=readFileSync(path), files=readdirSync(dirname(path)).sort();
  const outcome=await probeLauncher(entry,path,"node",group);
  assert.deepEqual(outcome,{ok:true,tools:5,reason:"probe_discovered"});
  assert.deepEqual(readFileSync(path),before);
  // SQLite can create transient WAL/SHM coordination files even when the
  // connection is read-only. Neither is another database or a memory write.
  const after=readdirSync(dirname(path)).sort();
  assert.ok(files.every(file=>after.includes(file)));
  assert.ok(after.every(file=>files.includes(file)||["memory.db-shm","memory.db-wal"].includes(file)));
}));

test("group probe fails closed for absent and hardlink-aliased database, without launch or writes",async()=>fixture(async(home,path,entry)=>{
  const marker=join(home,"launched");
  const script=join(home,"trap.cjs");
  writeFileSync(script,`require("node:fs").writeFileSync(${JSON.stringify(marker)},"unexpected");`);
  entry.args=[script];
  assert.equal((await probeLauncher(entry,path,"node",group)).ok,false);
  assert.equal(existsSync(dirname(path)),false);
  assert.equal(existsSync(marker),false);
  mkdirSync(dirname(path),{recursive:true});
  const unrelated=join(home,"unrelated.db");
  writeFileSync(unrelated,"sentinel");
  linkSync(unrelated,path);
  const outcome=await probeLauncher(entry,path,"node",group);
  assert.equal(outcome.reason,"probe_database_missing_or_unsafe");
  assert.equal(existsSync(marker),false);
  assert.equal(readFileSync(unrelated,"utf8"),"sentinel");
  assert.equal(readFileSync(path,"utf8"),"sentinel");
}));

test("group probe rejects bad marker/path/profile and inherited advanced environment before launch",async()=>fixture(async(home,path,entry)=>{
  mkdirSync(dirname(path),{recursive:true});writeFileSync(path,"sentinel");
  const marker=join(home,"launched");const script=join(home,"trap.cjs");
  writeFileSync(script,`require("node:fs").writeFileSync(${JSON.stringify(marker)},"unexpected");`);
  entry.args=[script];
  const altered=(patch:Record<string,string>)=>({...entry,env:{...entry.env!,...patch}});
  for(const [candidate,slug] of [
    [altered({CORTEXDB_AGENT_GROUP:"other"}),group],
    [altered({CORTEXDB_TOOL_PROFILE:"other"}),group],
    [altered({CORTEXDB_PATH:join(home,"private.db")}),group],
    [altered({CORTEXDB_HTTP_TOKEN:"private-fixture"}),group],
    [entry,"../escape"],
  ] as [ServerEntry,string][]) {
    assert.equal((await probeLauncher(candidate,path,"node",slug)).reason,"probe_database_environment_mismatch");
  }
  const otherHome=join(home,"another");
  const otherPath=join(otherHome,".cortexdb","shared",group,"memory.db");
  mkdirSync(dirname(otherPath),{recursive:true});writeFileSync(otherPath,"other");
  assert.equal((await probeLauncher(altered({CORTEXDB_PATH:otherPath}),otherPath,"node",group)).reason,"probe_database_environment_mismatch");
  for(const key of ["CORTEXDB_ENCRYPTION_KEY","CORTEXDB_AGENT_GROUP","CORTEXDB_MCP_TEST_DIST","CORTEXDB_HTTP_TOKEN"]){
    process.env[key]="private-fixture";
    try{assert.equal((await probeLauncher(entry,path,"node",group)).reason,"probe_advanced_environment");}
    finally{delete process.env[key];}
  }
  assert.equal(existsSync(marker),false);
  assert.equal(readFileSync(path,"utf8"),"sentinel");
  assert.equal(readFileSync(otherPath,"utf8"),"other");
}));

test("named group probe verifies exact group identity and rejects an extended tool catalogue",async()=>fixture(async(home,path,entry)=>{
  mkdirSync(dirname(path),{recursive:true});writeFileSync(path,"sentinel");
  const tools=["memory_search","memory_context","memory_history","memory_verify","memory_manage"];
  for(const [name,catalogue,expected] of [
    ["cortexdb",tools,"probe_discovery_failed"],
    ["cortexdb-group-"+group,[...tools,"unexpected_tool"],"probe_unexpected_catalogue"],
    ["cortexdb-group-"+group,[...tools,tools[0]],"probe_unexpected_catalogue"],
  ] as [string,string[],string][]){
    const script=join(home,"fake.cjs");
    writeFileSync(script,`
      const readline=require("node:readline"); const input=readline.createInterface({input:process.stdin});
      input.on("line",line=>{const m=JSON.parse(line);if(m.method==="initialize")
        console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2025-11-25",serverInfo:{name:${JSON.stringify(name)}},capabilities:{tools:{}}}}));
      else if(m.method==="tools/list") console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:{tools:${JSON.stringify(catalogue.map(name=>({name})))}}}));
      else if(m.method!=="notifications/initialized") process.exit(3);});
    `);
    assert.equal((await probeLauncher({...entry,args:[script]},path,"node",group)).reason,expected);
  }
  assert.equal(readFileSync(path,"utf8"),"sentinel");
}));
