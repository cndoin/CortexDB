#!/usr/bin/env node
/** Optional native Codex App Server multi-group acceptance: actual MCP calls
 * against a keyless local provider fixture, with zero model requests.
 * Usage: npm run build:cli; node scripts/check-native-codex-groups.mjs /absolute/path/to/codex
 */
import assert from "node:assert/strict";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:http";
import {createInterface} from "node:readline";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url)),codex=process.argv[2]||'codex';
assert.ok(existsSync(cli),"Build CortexDB CLI before testing");
const root=mkdtempSync(join(tmpdir(),"cortex-native-codex-groups-中文 space-"));
const profile=join(root,"profile"),work=join(root,"work");
mkdirSync(profile);mkdirSync(work);
const scratch=join(root,"tmp");mkdirSync(scratch);
const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>
  /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|SYSTEMDRIVE|LANG|LC_ALL|TMPDIR|TEMP|TMP)$/i.test(key)));
Object.assign(env,{TMP:scratch,TEMP:scratch,TMPDIR:scratch,HOME:root,USERPROFILE:root,CODEX_HOME:profile,APPDATA:root,LOCALAPPDATA:root,XDG_RUNTIME_DIR:root,NO_PROXY:"127.0.0.1,localhost",NO_COLOR:"1",CORTEXDB_NEURAL:"0",HF_HUB_OFFLINE:"1",TRANSFORMERS_OFFLINE:"1"});
let providerCalls=0;
const endpoint=createServer((req,res)=>{providerCalls++;req.resume();res.writeHead(503);res.end("unexpected model request");});
try{
 endpoint.listen(0,"127.0.0.1");await once(endpoint,"listening");
 const source=['model = "gpt-5.4"','model_provider = "fixture"','project_root_markers = [".git"]','[analytics]','enabled = false','[model_providers.fixture]','name = "Local fixture"',`base_url = "http://127.0.0.1:${endpoint.address().port}/v1"`,'wire_api = "responses"','requires_openai_auth = false',`[projects.${JSON.stringify(work)}]`,'trust_level = "untrusted"',''].join('\n');
 writeFileSync(join(profile,'config.toml'),source);
 function run(executable,args){const r=spawnSync(executable,args,{cwd:work,env,encoding:"utf8",timeout:20000});assert.equal(r.status,0,r.stderr+r.stdout);return r.stdout}
 const version=run(codex,['--version']).trim();
 run(process.execPath,[cli,'install','--target','codex','--isolated','--core-tools']);
 for(const slug of ['alpha','beta'])run(process.execPath,[cli,'memory-group','join',slug,'--target','codex']);
 const installed=readFileSync(join(profile,'config.toml'),'utf8');
 assert.ok(installed.startsWith(source));
 const names=['cortexdb','cortexdb-group-alpha','cortexdb-group-beta'];
 const dbPaths=[join(root,'.cortexdb','agents','codex','memory.db'),join(root,'.cortexdb','shared','alpha','memory.db'),join(root,'.cortexdb','shared','beta','memory.db')];
 assert.deepEqual(JSON.parse(run(codex,['mcp','list','--json'])).map(row=>row.name).sort(),names);
 names.forEach((name,i)=>assert.equal(JSON.parse(run(codex,['mcp','get',name,'--json'])).transport.env.CORTEXDB_PATH,dbPaths[i]));
 const tools=["memory_write","memory_search","memory_context","memory_history","memory_manage","memory_link","memory_feedback","memory_verify"];
 let invocations=0;
 async function client(job,reader=false){
  const child=spawn(codex,['app-server','--listen','stdio://'],{cwd:work,env,stdio:['pipe','pipe','pipe']});
  child.stderr.resume();child.stdin.on('error',()=>{});
  let id=0,failure;const pending=new Map();const exited=once(child,'exit');
  function failAll(error){failure=error;for(const callback of pending.values())callback(error);pending.clear()}
  child.once('error',failAll);child.once('exit',()=>failAll(new Error('native Codex exited')));
  const lines=createInterface({input:child.stdout});
  lines.on('line',line=>{try{const msg=JSON.parse(line),callback=pending.get(msg.id);if(callback&&(msg.result!==undefined||msg.error))callback(msg.error?new Error(JSON.stringify(msg.error)):null,msg.result)}catch(error){failAll(error)}});
  function rpc(method,params){return new Promise((resolve,reject)=>{if(failure){reject(failure);return}const request=++id,timer=setTimeout(()=>{pending.delete(request);reject(new Error('Timeout '+method))},20000);pending.set(request,(error,result)=>{clearTimeout(timer);pending.delete(request);error?reject(error):resolve(result)});child.stdin.write(JSON.stringify({id:request,method,params})+'\n')})}
  try{
   await rpc('initialize',{clientInfo:{name:'CortexDB group fixture',version:'1.0.0'},capabilities:{experimentalApi:true}});child.stdin.write(JSON.stringify({method:'initialized'})+'\n');
   const start=await rpc('thread/start',{cwd:work,ephemeral:true,environments:[],modelProvider:'fixture',model:'gpt-5.4',sandbox:'read-only',approvalPolicy:'never'});
   const threadId=start.thread.id;
   for(const name of names){
    const list=await rpc('mcpServerStatus/list',{threadId,serverName:name,detail:'toolsAndAuthOnly'});
    const server=list.data.find(row=>row.name===name);assert.ok(server,name+' unavailable');
    const expected=reader&&name==='cortexdb-group-alpha'?tools.filter(t=>!["memory_write","memory_feedback","memory_link"].includes(t)):tools;
    assert.deepEqual(Object.keys(server.tools).sort(),[...expected].sort());
   }
   await job(async(server,tool,args)=>{invocations++;const response=await rpc('mcpServer/tool/call',{threadId,server,tool,arguments:args});assert.ok(!response.isError,`${server} ${tool} failed`);return response.structuredContent??JSON.parse(response.content.find(value=>value.type==='text').text)});
  }finally{lines.close();child.stdin.end();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,1200))]);if(child.exitCode===null)child.kill();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,1200))]);
    // A background native helper may inherit the stdio handles on Windows.
    child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();
  }
 }
 const marker='Synthetic unique group alpha fixture';
 await client(async call=>{
  await call('cortexdb-group-alpha','memory_write',{content:marker,topic:'group-fixture',request_id:'alpha-fixture'});
  for(const name of names){const result=await call(name,'memory_search',{query:marker,topic:'group-fixture'});assert.equal(result.ranked.some(row=>row.content===marker),name==='cortexdb-group-alpha')}
 });
 await client(async call=>{
  for(const name of names){const result=await call(name,'memory_search',{query:marker,topic:'group-fixture'});assert.equal(result.ranked.some(row=>row.content===marker),name==='cortexdb-group-alpha')}
 });
 assert.equal(readFileSync(join(profile,'config.toml'),'utf8'),installed);assert.equal(providerCalls,0);
 run(process.execPath,[cli,'memory-group','join','alpha','--target','codex','--access','read-only']);
 const changed=readFileSync(join(profile,'config.toml'),'utf8');
 assert.ok(changed.startsWith(source));
 await client(async call=>{
  const result=await call('cortexdb-group-alpha','memory_search',{query:marker,topic:'group-fixture'});
  assert.ok(result.ranked.some(row=>row.content===marker));
 },true);
 assert.equal(readFileSync(join(profile,'config.toml'),'utf8'),changed);assert.equal(providerCalls,0);
 console.log(JSON.stringify({nativeCodex:version,uniqueRegistrations:3,nativeTools:24,readerToolsAfterRestart:5,mcpInvocations:invocations,clientProcesses:3,privateGroupIsolation:true,persistentGroupRetrieval:true,configPreserved:true,providerCalls}));
}finally{endpoint.close();endpoint.closeAllConnections();await rm(root,{recursive:true,force:true,maxRetries:process.platform==="win32"?25:6,retryDelay:200})}
