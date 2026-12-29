import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isValidAgentGroupName,isValidMemoryGroupName } from "../src/cli/memory-group-name.js";

it("named group slugs fit DeepSeek Harness' 32-character registration limit without changing legacy group names",()=>{
  assert.equal(isValidAgentGroupName("a".repeat(17)),true);
  assert.equal(("cortexdb-group-"+"a".repeat(17)).length,32);
  for(const name of ["a".repeat(18),"with_underscore","../x","con","lpt1","a B",""])assert.equal(isValidAgentGroupName(name),false);
  assert.equal(isValidMemoryGroupName("a".repeat(63)),true);
});

it("old single-library registration to the same group cannot be duplicated, nor can two targets alias one config", {timeout:90000},()=>{
  const home=mkdtempSync(join(tmpdir(),"cortex-agent-group-regression-"));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k,v])=>v!==undefined&&!k.startsWith("CORTEXDB_"))) as NodeJS.ProcessEnv & Record<string,string>;
  Object.assign(env,{NODE_ENV:"test",HOME:home,USERPROFILE:home,APPDATA:home,XDG_CONFIG_HOME:join(home,".config"),CLAUDE_CONFIG_DIR:home,CODEX_HOME:join(home,".codex"),CLINE_MCP_SETTINGS_PATH:"",CLINE_DIR:join(home,".cline"),NO_COLOR:"1"});
  const config=join(home,".claude.json");
  writeFileSync(config,'{"mcpServers":{}}');
  const cli=fileURLToPath(new URL("../src/cli-entry.ts",import.meta.url));
  const run=(args:string[],extra:Record<string,string>={})=>spawnSync(process.execPath,["--import",import.meta.resolve("tsx"),cli,...args],{cwd:home,env:{...env,...extra},encoding:"utf8",timeout:30000});
  try{
    assert.equal(run(["install","--target","claude-code","--share-group","team"]).status,0);
    const legacy=readFileSync(config);
    const duplicate=run(["memory-group","join","team","--target","claude-code","--dry-run"]);
    assert.notEqual(duplicate.status,0,duplicate.stdout+duplicate.stderr);
    assert.match(duplicate.stdout+duplicate.stderr,/already points to this group/);
    assert.deepEqual(readFileSync(config),legacy);
    assert.equal(run(["install","--target","claude-code","--isolated"]).status,0);
    const isolated=readFileSync(config);
    const alias=run(["memory-group","join","team","--target","claude-code"],{CLINE_MCP_SETTINGS_PATH:config});
    assert.notEqual(alias.status,0,alias.stdout+alias.stderr);
    assert.match(alias.stdout+alias.stderr,/same configuration/);
    assert.deepEqual(readFileSync(config),isolated);
    assert.equal(run(["memory-group","join","team","--target","claude-code"]).status,0);
    const parsed=JSON.parse(readFileSync(config,"utf8"));
    assert.ok(parsed.mcpServers.cortexdb);
    assert.ok(parsed.mcpServers["cortexdb-group-team"]);
    assert.notEqual(parsed.mcpServers.cortexdb.env.CORTEXDB_PATH,parsed.mcpServers["cortexdb-group-team"].env.CORTEXDB_PATH);
    assert.equal(existsSync(join(home,".cortexdb","shared","team","memory.db")),false);
  }finally{rmSync(home,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
});

it("named group CLI probe refuses first-use creation and verifies an existing store without writes", {timeout:60000,skip:!existsSync(fileURLToPath(new URL("../dist/cli.js",import.meta.url)))},async()=>{
  const home=mkdtempSync(join(tmpdir(),"cortex-agent-group-probe-cli-"));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k,v])=>v!==undefined&&!k.startsWith("CORTEXDB_"))) as NodeJS.ProcessEnv & Record<string,string>;
  Object.assign(env,{NODE_ENV:"test",HOME:home,USERPROFILE:home,APPDATA:home,XDG_CONFIG_HOME:join(home,".config"),CLAUDE_CONFIG_DIR:home,CODEX_HOME:join(home,".codex"),CLINE_MCP_SETTINGS_PATH:"",CLINE_DIR:join(home,".cline"),NO_COLOR:"1"});
  writeFileSync(join(home,".claude.json"),'{"mcpServers":{}}');
  const cli=fileURLToPath(new URL("../dist/cli.js",import.meta.url));
  const run=(...args:string[])=>spawnSync(process.execPath,[cli,...args],{cwd:home,env,encoding:"utf8",timeout:20000});
  try{
    const joined=run("memory-group","join","probe-team","--target","claude-code");
    assert.equal(joined.status,0,joined.stdout+joined.stderr);
    const db=join(home,".cortexdb","shared","probe-team","memory.db");
    const probe=()=>run("memory-group","probe","probe-team","--target","claude-code");
    assert.notEqual(probe().status,0);
    assert.equal(existsSync(db),false);
    const {MemoryService}=await import("../src/storage/service.js");
    const service=new MemoryService({dbPath:db});service.close();
    const before=readFileSync(db),cfg=readFileSync(join(home,".claude.json"));
    const checked=probe();
    assert.equal(checked.status,0,checked.stdout+checked.stderr);
    assert.match(checked.stdout,/read-only discovery verified \(5 tools/);
    assert.deepEqual(readFileSync(db),before);
    assert.deepEqual(readFileSync(join(home,".claude.json")),cfg);
  }finally{rmSync(home,{recursive:true,force:true,maxRetries:6,retryDelay:200});}
});
