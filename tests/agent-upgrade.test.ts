import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {
  injectJsonServer,joinGroupRegistration,removeGroupRegistration,writeAgentConfig,type ServerEntry
} from "../src/cli/config-writer.js";

const entry:ServerEntry={command:"node",args:["new path/服务.js"],env:{CORTEXDB_PATH:"memory.db"}};
const id="18446744073709551615";
const fragment='"sessionId" : '+id+', "rawName": "\\u4e2d\\u6587"';
function withProfile(work:(path:string,dir:string)=>void){
  const dir=mkdtempSync(join(tmpdir(),"agent-upgrade-"));
  try{work(join(dir,"config.json"),dir);}
  finally{rmSync(dir,{recursive:true,force:true,maxRetries:6});}
}

test("private install and upgrade preserve exact JSON tokens in client history, siblings and custom server options",()=>{
  for(const options of [{},{nativeOpenCode:true},{nativeCline:true},{nativeCopilot:true}]){
    const cfg={...entry,...options};
    const original='{\r\n  "history": [{'+fragment+'}]\r\n}\r\n';
    const first=injectJsonServer(original,"cortexdb",cfg);
    assert(first.content.includes(fragment));
    assert(!/(^|[^\r])\n/.test(first.content));
    const source=first.content.replace('"cortexdb": {','"sibling": {'+fragment+'}, "cortexdb": {"metadata": {'+fragment+'}, ');
    const upgraded=injectJsonServer(source,"cortexdb",{...cfg,command:"new-node",args:["updated.js"],env:{CORTEXDB_PATH:"new.db"}});
    assert.equal(upgraded.content.split(fragment).length,4);
    assert(!/(^|[^\r])\n/.test(upgraded.content));
    const parsed=JSON.parse(upgraded.content);
    const result=(parsed.mcp?.servers??parsed.mcpServers).cortexdb;
    const launch=result.transport??result;
    assert.equal(Array.isArray(launch.command)?launch.command[0]:launch.command,"new-node");
    assert.equal((result.transport?.env??result.env??result.environment).CORTEXDB_PATH,"new.db");
    const same=injectJsonServer(upgraded.content,"cortexdb",{...cfg,command:"new-node",args:["updated.js"],env:{CORTEXDB_PATH:"new.db"}});
    assert.equal(same.changed,false);
    assert.equal(same.content,upgraded.content);
  }
});

test("private and shared writes honor one lock and preserve a previously joined reader on upgrade",()=>withProfile((path,dir)=>{
  const original='{"history":{'+fragment+'}}';
  writeFileSync(path,original);
  const name="cortexdb-group-build";
  const reader={...entry,env:{CORTEXDB_PATH:"build.db",CORTEXDB_READ_ONLY:"1"}};
  joinGroupRegistration(path,"json",name,reader);
  const registration=readFileSync(path,"utf8");
  const lock=path+".cortexdb-group.lock";
  writeFileSync(lock,"other writer");
  const files=readdirSync(dir).sort();
  assert.throws(()=>writeAgentConfig(path,"json","cortexdb",entry),/busy/);
  assert.deepEqual(readdirSync(dir).sort(),files);
  assert.equal(readFileSync(lock,"utf8"),"other writer");
  assert.equal(readFileSync(path,"utf8"),registration);
  rmSync(lock);
  const result=writeAgentConfig(path,"json","cortexdb",entry);
  assert.equal(readFileSync(result.backup!,"utf8"),registration);
  assert.deepEqual(JSON.parse(readFileSync(path,"utf8")).mcpServers[name],reader);
  removeGroupRegistration(path,"json",name,reader);
  const after=readFileSync(path,"utf8");
  assert(after.includes(fragment));
  assert.deepEqual(JSON.parse(after).mcpServers,{cortexdb:entry});
}));

test("private installation and doctor detect overlapping profiles before changing either client",()=>withProfile((_path,home)=>{
  const profile=join(home,".workbuddy");
  mkdirSync(profile);
  const config=join(profile,"mcp.json");
  writeFileSync(config,"{}");
  const env:NodeJS.ProcessEnv={HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,TMPDIR:home,TEMP:home,TMP:home,
    PATH:process.env.PATH,SYSTEMROOT:process.env.SYSTEMROOT,XDG_CONFIG_HOME:home,KIMI_SHARE_DIR:profile,NODE_ENV:"test"};
  function run(...args:string[]){
    const cmd=["--import",import.meta.resolve("tsx"),fileURLToPath(new URL("../src/cli-entry.ts",import.meta.url))];
    const result=spawnSync(process.execPath,[...cmd,...args],{cwd:home,env,encoding:"utf8",timeout:30000,windowsHide:true});
    assert.equal(result.error,undefined);
    assert.notEqual(result.status,0);
    return result;
  }
  for(const target of ["all","workbuddy","kimi-code"]){
    const result=run("install","--target",target);
    assert.match(result.stdout+result.stderr,/same configuration/);
  }
  const doctor=JSON.parse(run("doctor","--target","workbuddy","--json").stdout);
  assert(doctor.checks.some((check:{reason:string})=>check.reason==="config_manual_review"));
  assert.equal(readFileSync(config,"utf8"),"{}");
  assert.deepEqual(readdirSync(profile),["mcp.json"]);
}));

test("invalid UTF-8 and ambiguous client settings are left intact",()=>withProfile((path,dir)=>{
  const bytes=Buffer.concat([Buffer.from('{"note":"'),Buffer.from([0xff]),Buffer.from('"}')]);
  writeFileSync(path,bytes);
  for(const preview of [true,false])assert.throws(()=>writeAgentConfig(path,"json","cortexdb",entry,{preview}),/UTF-8/);
  assert.deepEqual(readFileSync(path),bytes);
  assert.deepEqual(readdirSync(dir),["config.json"]);
  for(const input of ['{"mcp":null}','{"mcp":{"servers":null}}'])
    assert.throws(()=>injectJsonServer(input,"cortexdb",{...entry,nativeOpenCode:true}),/not an object/);
  for(const conflicting of [{transport:{type:"stdio"},env:{CUSTOM:"kept"}},{transport:{type:"stdio",url:"remote"}}])
    assert.throws(()=>injectJsonServer(JSON.stringify({mcpServers:{cortexdb:conflicting}}),"cortexdb",{...entry,nativeCline:true}),/Ambiguous/);
}));
