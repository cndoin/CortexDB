#!/usr/bin/env node
/** Real ordinary and explicitly enabled Inspector launches against a disposable,
 * already-built candidate package. No session connection code goes to logs/files.
 * Usage: node scripts/smoke-installed-ui-manager.mjs <candidate-package-root>
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const [argument]=process.argv.slice(2);
assert.ok(argument&&process.argv.length===3,"usage: smoke-installed-ui-manager.mjs <candidate-package-root>");
const packageRoot=resolve(argument);
const manifest=JSON.parse(readFileSync(join(packageRoot,"package.json"),"utf8"));
const sourceRoot=resolve(fileURLToPath(new URL("..",import.meta.url)));
const expectedManifest=JSON.parse(readFileSync(join(sourceRoot,"package.json"),"utf8"));
assert.equal(manifest.name,expectedManifest.name,"not a CortexDB package");
assert.ok(existsSync(join(packageRoot,".next","BUILD_ID")),"run ordinary Inspector first-use build before this test");
const cli=join(packageRoot,manifest.bin.cortexdb);
assert.ok(existsSync(cli),"compiled CLI missing");
const root=mkdtempSync(join(tmpdir(),"cortexdb-ui-manager "));
const home=join(root,"home"),work=join(root,"workspace"),scratch=join(root,"tmp");
const codex=join(home,"codex"),claude=join(home,"claude");
for(const path of [home,work,scratch,codex,claude])mkdirSync(path,{recursive:true});
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH)$/i.test(key)));
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:join(home,"AppData"),LOCALAPPDATA:join(home,"LocalAppData"),
  XDG_CONFIG_HOME:join(home,".config"),CODEX_HOME:codex,CLAUDE_CONFIG_DIR:claude,
  TMPDIR:scratch,TMP:scratch,TEMP:scratch,NEXT_TELEMETRY_DISABLED:"1",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",
  CORTEXDB_DEMO:"0",CORTEXDB_NEURAL:"0",npm_config_offline:"true",NO_COLOR:"1"});
const cfgClaude=join(claude,".claude.json"),cfgCodex=join(codex,"config.toml");
writeFileSync(cfgClaude,JSON.stringify({theme:"dark",mcpServers:{other:{command:"unrelated"}}}));
writeFileSync(cfgCodex,"# untouched\n[mcp_servers.other]\ncommand = \"unrelated\"\n");
function cliRun(...args){
  const child=spawnSync(process.execPath,[cli,...args],{cwd:work,env,encoding:"utf8",windowsHide:true,timeout:30_000});
  assert.equal(child.status,0,"fixture registration failed");
}
// Fixed synthetic stale capability, never user data. Set a lowercase spelling
// too; Windows environment keys are case-insensitive. Neither can enable plain ui.
const stale="a".repeat(64);
const staleEnv={CORTEXDB_GROUP_MANAGER_TOKEN:stale,cortexdb_group_manager_token:stale,
  CORTEXDB_GROUP_MANAGER_CWD:work,cortexdb_group_manager_cwd:work,
  CORTEXDB_GROUP_MANAGER_CLI:cli,cortexdb_group_manager_cli:cli};
let running;
let cleaning;
const cleanOnce=()=>cleaning??=cleanup();
for(const [signal,code] of [["SIGINT",130],["SIGTERM",143]])process.once(signal,async()=>{
  try{await cleanOnce();}finally{process.exit(code);}
});
function freePort(){
  return new Promise((resolvePort,reject)=>{
    const listener=createServer();
    listener.once("error",reject);
    listener.listen(0,"127.0.0.1",()=>{
      const port=listener.address().port;
      listener.close(error=>error?reject(error):resolvePort(port));
    });
  });
}
/** Always connect to the actual IPv4 bind; set a matching literal HTTP host
 * explicitly to exercise both localhost and 127.0.0.1 browser-origin aliases. */
function http(port,{host="127.0.0.1",path="/",body,token}={}){
  return new Promise((resolveRequest,reject)=>{
    const payload=body===undefined?undefined:JSON.stringify(body);
    const headers={Host:host+":"+port};
    if(payload!==undefined)Object.assign(headers,{Origin:"http://"+host+":"+port,
      "Sec-Fetch-Site":"same-origin","Content-Type":"application/json",
      "Content-Length":Buffer.byteLength(payload),Authorization:"Bearer "+token});
    const req=request({hostname:"127.0.0.1",port,path,method:payload===undefined?"GET":"POST",headers},res=>{
      let text="";res.setEncoding("utf8");res.on("data",chunk=>{
        text+=chunk;if(text.length>512*1024)req.destroy(new Error("oversized fixture response"));
      });
      res.once("end",()=>resolveRequest({status:res.statusCode,text}));
      res.once("error",()=>reject(new Error("fixture response failed")));
    });
    req.setTimeout(45_000,()=>req.destroy(new Error("fixture request timed out")));
    req.once("error",reject);req.end(payload);
  });
}
async function launch(management){
  const port=await freePort();
  const state={port,token:undefined,sawToken:false,exited:false,child:null};
  const child=spawn(process.execPath,[cli,"ui","--port",String(port),...(management?["--manage-agents"]:[])],{
    cwd:work,env:{...env,...staleEnv},stdio:["ignore","pipe","pipe"],windowsHide:true,detached:process.platform!=="win32"});
  state.child=child;running=state;
  let carry="";
  child.stdout.setEncoding("utf8").on("data",chunk=>{
    // Keep at most a small split-line tail. Never print or persist child output.
    const window=carry+chunk;
    const match=/Connection code: ([0-9a-f]{64})(?![0-9a-f])/.exec(window);
    if(match){state.token=match[1];state.sawToken=true;}
    carry=window.slice(-128);
  });
  child.stderr.resume();
  child.once("exit",()=>{state.exited=true;});
  child.once("error",()=>{state.exited=true;});
  const deadline=Date.now()+60_000;
  let page;
  while(Date.now()<deadline&&!state.exited){
    try{page=await http(port);}catch{await delay(250);continue;}
    if(page.status===200&&(!management||state.sawToken))break;
    await delay(250);
  }
  assert.ok(!state.exited&&page?.status===200,"Inspector did not become ready");
  assert.equal(state.sawToken,management,"CLI management capability presentation did not match its mode");
  return state;
}
async function api(state,body,token,host="127.0.0.1"){
  const result=await http(state.port,{host,path:"/api/agent-groups",body,token});
  // Never include response body or credentials in assertion diagnostics.
  let data;try{data=JSON.parse(result.text);}catch{throw new Error("manager API response was not JSON");}
  assert.ok(data!==null&&typeof data==="object","manager API response malformed");
  return {status:result.status,data};
}
async function stop(state){
  if(!state)return;
  state.token=undefined;
  const pid=state.child?.pid;
  if(pid){
    if(process.platform==="win32"){
      spawnSync("taskkill",["/PID",String(pid),"/T","/F"],{stdio:"ignore",windowsHide:true});
    }else{
      try{process.kill(-pid,"SIGTERM");}catch(error){if(error.code!=="ESRCH")throw error;}
      for(let i=0;i<50;i++){
        try{process.kill(-pid,0);}catch(error){if(error.code==="ESRCH")break;throw error;}
        await delay(100);
      }
      try{process.kill(-pid,"SIGKILL");}catch(error){if(error.code!=="ESRCH")throw error;}
    }
    let closed=false;
    // Do not report success if an owned HTTP listener is still responding.
    for(let i=0;i<40;i++){
      try{await http(state.port);}catch{closed=true;break;}
      await delay(100);
    }
    assert.ok(closed,"disposable Inspector listener survived shutdown");
  }
  if(running===state)running=undefined;
}
async function cleanup(){
  try{await stop(running);}finally{rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
}
try{
  cliRun("install","--target","codex","--isolated");cliRun("install","--target","claude-code","--isolated");
  const before={codex:readFileSync(cfgCodex),claude:readFileSync(cfgClaude),
    codexFiles:readdirSync(codex).sort(),claudeFiles:readdirSync(claude).sort()};
  const checkNoWrite=()=>{
    assert.deepEqual(readFileSync(cfgClaude),before.claude);
    assert.deepEqual(readFileSync(cfgCodex),before.codex);
    assert.deepEqual(readdirSync(claude).sort(),before.claudeFiles);
    assert.deepEqual(readdirSync(codex).sort(),before.codexFiles);
  };
  const ordinary=await launch(false);
  const studio=await http(ordinary.port,{path:"/studio"});
  assert.equal(studio.status,200,"Studio route missing from the installed package");
  const deniedGroup=await http(ordinary.port,{path:"/api/studio",body:{action:"list",group:"alpha"},token:stale});
  assert.equal(deniedGroup.status,403,"ordinary Studio exposed a named group");
  const denied=await api(ordinary,{action:"status"},stale);
  assert.equal(denied.status,403,"ordinary UI must not inherit a stale manager capability");
  assert.equal(denied.data.ok,false);checkNoWrite();
  await stop(ordinary);

  const manager=await launch(true);
  // Avoid strict.equal/notEqual of any token, which could expose it on failure.
  assert.ok(typeof manager.token==="string"&&/^[0-9a-f]{64}$/.test(manager.token)&&manager.token!==stale,
    "manager did not produce a fresh private capability");
  assert.equal((await api(manager,{action:"status"},stale)).status,403,"stale capability unexpectedly accepted");
  const loopback=await api(manager,{action:"status"},manager.token);
  const localhost=await api(manager,{action:"status"},manager.token,"localhost");
  for(const result of [loopback,localhost]){
    assert.equal(result.status,200,"literal loopback manager status failed");
    assert.equal(result.data.ok,true);
    assert.ok(Array.isArray(result.data.status?.groups),"status groups missing");
    assert.equal(result.data.status.groups.length,0,"manager starts without any shared group");
  }
  const plan={schema_version:1,operations:[
    {action:"join",group:"alpha",target:"claude-code"},
    {action:"join",group:"alpha",target:"codex"},
    {action:"join",group:"beta",target:"claude-code"}]};
  const preview=await api(manager,{action:"preview",plan},manager.token,"localhost");
  assert.equal(preview.status,200,"actual installed preview failed");
  assert.equal(preview.data.ok,true);
  assert.ok(typeof preview.data.receipt==="string"&&/^[0-9a-f]{64}$/.test(preview.data.receipt),"preview did not issue receipt");
  checkNoWrite();
  for(const group of ["alpha","beta"])assert.equal(existsSync(join(home,".cortexdb","shared",group,"memory.db")),false);
  const apply=await api(manager,{action:"apply",plan,receipt:preview.data.receipt},manager.token);
  assert.equal(apply.status,200,"actual installed apply failed");
  assert.equal(apply.data.ok,true);
  const replay=await api(manager,{action:"apply",plan,receipt:preview.data.receipt},manager.token);
  assert.equal(replay.status,409,"consumed preview accepted twice");
  const refreshed=await api(manager,{action:"status"},manager.token);
  assert.equal(refreshed.status,200);
  const groups=refreshed.data.status.groups;
  const matching=(name,agent)=>groups.some(g=>g.name===name&&g.members.some(m=>m.agent===agent&&m.state==="matching"));
  assert.ok(matching("alpha","claude-code")&&matching("alpha","codex")&&matching("beta","claude-code")&&!matching("beta","codex"),
    "applied overlapping membership not reflected in actual status");
  const json=JSON.parse(readFileSync(cfgClaude,"utf8"));
  assert.ok(json.mcpServers.cortexdb&&json.mcpServers["cortexdb-group-alpha"]&&json.mcpServers["cortexdb-group-beta"]);
  assert.equal(json.theme,"dark");assert.equal(json.mcpServers.other.command,"unrelated");
  const toml=readFileSync(cfgCodex,"utf8");
  assert.ok(toml.includes("cortexdb-group-alpha")&&!toml.includes("cortexdb-group-beta")&&toml.includes("untouched"));
  for(const group of ["alpha","beta"])assert.equal(existsSync(join(home,".cortexdb","shared",group,"memory.db")),false);
  const requestStudio=async body=>{
    const reply=await http(manager.port,{path:"/api/studio",body,token:manager.token});
    assert.equal(reply.status,200,"installed Studio request failed");
    return JSON.parse(reply.text);
  };
  const id="44d63075-e2c5-45db-bdc0-e268da082f81";
  const lines=[{author:"me",text:"Installed fixture"}];
  await requestStudio({action:"start",group:"alpha",title:"Installed chat",id,request:id,lines});
  assert.equal((await requestStudio({action:"read",group:"alpha",id})).messages[0]?.text,lines[0].text);
  assert.equal((await requestStudio({action:"list",group:"beta"})).threads.length,0);
  assert.equal(existsSync(join(home,".cortexdb","shared","beta","memory.db")),false);
  await stop(manager);
  console.log(JSON.stringify({platform:process.platform,arch:process.arch,node:process.version,version:manifest.version,
    packageKind:packageRoot.split(sep).includes("node_modules")?"installed":"source",
    ordinaryStaleTokenRejected:true,freshCapability:true,loopbackAndLocalhost:true,previewNoWrite:true,
    applyOverlappingGroups:true,receiptReplayDenied:true,actualStatus:true,privateConfigRetained:true,
    sharedDbNotCreated:true,shutdownVerified:true,modelCalls:0,gui:"HTTP endpoint tested; browser interactions separate"}));
}finally{await cleanOnce();}
