#!/usr/bin/env node
// Acceptance test for an extracted Studio ZIP. The supplied directory is read-only.
// Usage: node scripts/smoke-studio-bundle.mjs <extracted-root> [--offline]
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {copyFileSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from "node:fs";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createServer} from "node:net";
import {setTimeout as wait} from "node:timers/promises";

const [input,option,...extra]=process.argv.slice(2);
assert(input&&(!option||option==="--offline")&&!extra.length,
  "usage: node scripts/smoke-studio-bundle.mjs <extracted-root> [--offline]");
const from=resolve(input),win=process.platform==="win32";
const read=(file)=>readFileSync(file,"utf8");
const pkg=JSON.parse(read(join(from,"runtime","package.json")));
assert.equal(pkg.name,"cortexdb-studio-local");
assert.match(pkg.version,/^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.-]+)?$/);
const archive="cndoin-cortexdb-"+pkg.version+".tgz";
const files=["Open Studio.cmd","Try Demo.cmd","Open Studio.command","Try Demo.command","README.txt",
  ...["start.mjs","sample.mjs","package.json","package-lock.json",archive].map(f=>join("runtime",f))];
for(const path of files)assert(lstatSync(join(from,path)).isFile(),"missing "+path);
for(const name of ["Open Studio","Try Demo"]){
  const script=read(join(from,name+".command"));
  assert(!script.includes("\r"),"macOS launcher has Windows line endings");
  if(!win)assert.equal(spawnSync("sh",["-n",join(from,name+".command")]).status,0);
  assert(read(join(from,name+".cmd")).includes("call npm.cmd run "+(name==="Open Studio"?"studio":"demo")));
}

// Only fixed arguments, local numeric ports and command names reach npm.cmd.
const npm=args=>win?[process.env.ComSpec||"cmd.exe",["/d","/c","npm.cmd",...args]]:["npm",args];
let cache=process.env.npm_config_cache||process.env.NPM_CONFIG_CACHE;
if(option&& !cache){
  const result=spawnSync(...npm(["config","get","cache"]),{encoding:"utf8",windowsHide:true});
  assert.equal(result.status,0,"Could not resolve the npm cache");
  cache=result.stdout.trim();
}
const root=mkdtempSync(join(tmpdir(),"studio-安装 test-"));
const runtime=join(root,"runtime"),home=join(root,"home"),scratch=join(root,"tmp");
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
  /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|COMSPEC|WINDIR|LANG|LC_ALL|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|NO_PROXY|HTTPS?_PROXY|NODE_EXTRA_CA_CERTS)$/i.test(k)));
Object.assign(env,{HOME:home,USERPROFILE:home,APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,
  TMP:scratch,TEMP:scratch,TMPDIR:scratch,NO_COLOR:"1",NEXT_TELEMETRY_DISABLED:"1",
  CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1",
  ...(cache?{npm_config_cache:cache}:{}),...(option?{npm_config_offline:"true"}:{})});
const running=new Set();

async function freePort(){
  const server=createServer();
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const port=server.address().port;
  server.close();await once(server,"close");
  return port;
}
function launch(name,port){
  const child=spawn(...npm(["run",name,"--","--no-open","--port",String(port)]),{
    cwd:runtime,env,stdio:["ignore","pipe","pipe"],windowsHide:true,detached:!win});
  const state={child,port,base:"http://127.0.0.1:"+port,ready:false,codeSeen:false,log:"",closed:false};
  running.add(state);
  child.on("close",code=>{state.closed=true;state.code=code;});
  child.on("error",error=>{state.closed=true;state.code=error.code;});
  let carry="";
  // Drop the whole token line, including split chunks. Never echo user data.
  child.stdout.setEncoding("utf8").on("data",part=>{
    const text=carry+part;
    if(text.includes("Connection code: "))state.codeSeen=true;
    if(text.includes(name==="demo"?"Demo ready":"Studio ready"))state.ready=true;
    carry=text.slice(-20);
  });
  child.stderr.setEncoding("utf8").on("data",part=>{
    state.log=(state.log+part).slice(-2500);
  });
  return state;
}
async function waitFor(state,condition,timeout=480_000){
  const deadline=Date.now()+timeout;
  while(!condition()&&!state.closed&&Date.now()<deadline)await wait(150);
  if(!condition()){
    const safe=state.log.replace(/[a-f0-9]{32,}/gi,"[redacted]").replaceAll(root,"[fixture]");
    throw Error("Portable startup failed or timed out ("+(state.code??"running")+"). "+safe);
  }
}
async function post(state,body){
  const res=await fetch(state.base+"/api/studio",{method:"POST",headers:{"Content-Type":"application/json",
    Origin:state.base,"Sec-Fetch-Site":"same-origin"},body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(15000)});
  assert.equal(res.status,200,"Studio API failed at "+body.action);
  return res.json();
}
async function stop(state){
  const {child}=state;
  if(!state.closed&&child.pid){
    if(win){
      spawnSync("taskkill",["/PID",String(child.pid),"/T","/F"],{stdio:"ignore",windowsHide:true});
    }else{
      try{process.kill(-child.pid,"SIGTERM");}catch(e){if(e.code!=="ESRCH")throw e;}
    }
    await waitFor(state,()=>state.closed,15000);
  }
  running.delete(state);
}
async function checkStopped(state){
  await stop(state);
  for(let i=0;i<50;i++){
    try{await fetch(state.base+"/studio",{signal:AbortSignal.timeout(1000)});}
    catch{return;}
    await wait(100);
  }
  throw Error("Portable Studio listener survived shutdown");
}

try{
  for(const folder of [runtime,home,scratch])mkdirSync(folder);
  for(const path of files)copyFileSync(join(from,path),join(root,path));
  const demo=launch("demo",await freePort());
  let otherPort=await freePort();
  while(otherPort===demo.port)otherPort=await freePort();
  const main=launch("studio",otherPort);
  await Promise.all([demo,main].map(s=>waitFor(s,()=>s.ready)));
  assert(!demo.codeSeen&&main.codeSeen,"Unexpected management capability");
  assert(existsSync(join(runtime,"node_modules",".studio-ready")));
  assert(!readdirSync(runtime).some(n=>n.startsWith(".studio-previous-")),"Duplicate first-use install");
  const [sample,normal]=await Promise.all([demo,main].map(s=>post(s,{action:"mode"})));
  assert(sample.sample&&!sample.manager&&!normal.sample&&normal.manager,"Crossed Studio modes");
  let count=0;
  for(const group of ["","atelier","product","research"])count+=(await post(demo,{action:"list",group})).threads.length;
  assert.equal(count,8);
  const tutorial=await (await fetch("http://127.0.0.1:"+demo.port+"/api/memories")).json();
  assert.equal(tutorial.edges.length,4,"Missing sample graph");
  const ids=new Set(tutorial.nodes.map(node=>node.id));
  assert(tutorial.edges.every(edge=>ids.has(edge.from)&&ids.has(edge.to)),"Invalid sample endpoints");
  assert.equal((await post(main,{action:"list",group:""})).threads.length,0);
  const id=randomUUID();
  await post(main,{action:"start",group:"",id,request:randomUUID(),title:"Portable fixture",
    lines:[{author:"me",text:"Main only"}]});
  assert(!(await post(demo,{action:"list",group:""})).threads.some(t=>t.id===id));
  const version=spawnSync(...npm(["run","--silent","cli","--","--version"]),{
    cwd:runtime,env,windowsHide:true,encoding:"utf8",timeout:15000});
  assert.equal(version.status,0,"Portable CLI wrapper did not start");
  assert(version.stdout.includes(pkg.version),"Portable CLI version mismatch");
  // An occupied port must fail early, without disrupting the first listener.
  const duplicate=launch("studio",main.port);
  await waitFor(duplicate,()=>duplicate.closed,20000);
  assert(duplicate.code!==0&&duplicate.log.includes("Port unavailable"));
  assert.equal((await post(main,{action:"read",group:"",id})).messages[0].text,"Main only");
  await Promise.all([main,demo].map(checkStopped));

  // A failed upgrade must leave the installed CLI and memory intact.
  const stamp=join(runtime,"node_modules",".studio-ready");
  const before=read(stamp);
  writeFileSync(stamp,"older stamp");
  writeFileSync(join(runtime,archive),"truncated fixture");
  const corrupt=launch("studio",await freePort());
  await waitFor(corrupt,()=>corrupt.closed,20000);
  assert(corrupt.code!==0&&corrupt.log.includes("Incomplete Studio archive"));
  assert(existsSync(join(runtime,"node_modules","@cndoin","cortexdb","dist","cli.js")));
  copyFileSync(join(from,"runtime",archive),join(runtime,archive));
  writeFileSync(stamp,before);
  const again=launch("studio",await freePort());
  await waitFor(again,()=>again.ready,60000);
  assert.equal((await post(again,{action:"read",group:"",id})).messages[0].text,"Main only");
  await checkStopped(again);
  console.log(JSON.stringify({version:pkg.version,platform:process.platform,arch:process.arch,node:process.version,
    offline:!!option,concurrentFirstLaunch:true,isolatedDemo:true,portableCli:true,portConflict:true,
    failedUpgradePreservesInstall:true,restartPersistence:true,shutdown:true,modelCalls:0}));
}finally{
  await Promise.all([...running].map(stop));
  rmSync(root,{force:true,recursive:true,maxRetries:10,retryDelay:200});
}
