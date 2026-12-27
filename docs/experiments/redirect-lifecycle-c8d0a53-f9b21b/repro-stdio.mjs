import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';

const [repoArg,workArg,scenario] = process.argv.slice(2);
const consumer=resolve(repoArg), work=resolve(workArg);
mkdirSync(work,{recursive:true});
const home=join(work,'home'), db=join(work,'shared-synthetic.db'), log=join(work,'wire-events.jsonl'), summaryPath=join(work,'summary.json');
assert.ok(!existsSync(db)&&!existsSync(log),'Use a fresh output directory');
mkdirSync(home); const cli=join(consumer,'dist/cli.js');
const require=createRequire(join(consumer,'package.json'));
const Database=require('better-sqlite3');
const targets=['codex','claude-code','gemini'];
const env={HOME:home,USERPROFILE:home,NO_COLOR:'1',CORTEXDB_NEURAL:'0',PATH:process.env.PATH??'',NODE_ENV:'production'};
const now=()=>new Date().toISOString();
const metrics={wireCalls:0};
function event(type,data={}){const obj={at:now(),type,...data};appendFileSync(log,JSON.stringify(obj)+'\n');return obj;}
function parseExport(t,output){
 if(t==='codex'){
  const command=JSON.parse(output.match(/^command = (.+)$/m)[1]);
  const args=JSON.parse(output.match(/^args = (.+)$/m)[1]);
  const e={}; for(const line of output.split('\n'))if(/^CORTEXDB_[A-Z_]+ = /.test(line)){const [key,value]=line.split(/ = (.*)/s);e[key]=JSON.parse(value);}
  return{command,args,env:e};
 }
 return JSON.parse(output).mcpServers.cortexdb;
}
const configs=targets.map(t=>{
 const r=spawnSync(process.execPath,[cli,'mcp-config','--target',t,'--db',db,'--core-tools'],{cwd:work,env,encoding:'utf8',timeout:10000});
 assert.equal(r.status,0,t+' config export: '+r.stderr); const e=parseExport(t,r.stdout);
 assert.ok(isAbsolute(e.command));assert.equal(e.env.CORTEXDB_PATH,db); assert.equal(e.env.CORTEXDB_TOOL_PROFILE,'core');
 return e;
});
async function launch(i){
 const t=targets[i],e=configs[i],c=spawn(e.command,e.args,{cwd:work,env:{...env,...e.env},stdio:['pipe','pipe','pipe'],shell:false});
 const pending=new Map();let seq=0, closed=false, stderr='';
 const close=new Promise(resolve=>c.once('close',(code,signal)=>{closed=true;event('child_closed',{target:t,pid:c.pid,code,signal});for(const p of pending.values()){clearTimeout(p.timer);p.reject(new Error('child closed'));}pending.clear();resolve();}));
 c.on('error',err=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(err);}pending.clear();});
 c.stdin.on('error',()=>{});
 c.stderr.on('data',buf=>{stderr=(stderr+buf.toString()).slice(-2000);});
 const rl=createInterface({input:c.stdout});
 rl.on('line',line=>{
  try{const msg=JSON.parse(line),p=pending.get(msg.id);if(!p)return;pending.delete(msg.id);clearTimeout(p.timer);p.resolve(msg);}
  catch(err){event('protocol_non_json',{target:t,line:line.slice(0,500)});for(const p of pending.values()){clearTimeout(p.timer);p.reject(err);}pending.clear();}
 });
 function rpc(method,params){
  const id=++seq;
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{pending.delete(id);reject(new Error(t+' '+method+' timeout stderr='+stderr));},12000);
   pending.set(id,{timer,resolve,reject});c.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
  });
 }
 async function stop(){
  const wait=async ms=>{let timer;try{await Promise.race([close,new Promise(r=>timer=setTimeout(r,ms))]);}finally{clearTimeout(timer);}};
  c.stdin.end();await wait(200);if(!closed){c.kill('SIGTERM');await wait(1000);}if(!closed){c.kill('SIGKILL');await wait(1000);}
  assert.ok(closed,t+' child not closed');rl.close();
 }
 try{
  const initialized=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'shared-memory-synthetic-'+t,version:'1'}});
  assert.equal(initialized.result?.serverInfo?.name,'cortexdb');
  c.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const listed=await rpc('tools/list',{});assert.equal(listed.result?.tools?.length,8);
  event('child_ready',{target:t,pid:c.pid,tools:listed.result.tools.map(x=>x.name)});
  return {target:t,pid:c.pid,rpc,stop};
 }catch(err){await stop();throw err;}
}
async function tool(client,name,args,expectError=false){
 const start=performance.now(),raw=await client.rpc('tools/call',{name,arguments:args});
 const obj=raw.result, text=obj?.content?.find(x=>x.type==='text')?.text;
 let body;try{body=JSON.parse(text??'null');}catch{body={text};}
 const error=Boolean(raw.error||obj?.isError===true);
 metrics.wireCalls++;
 if(error!==expectError){event('unexpected_tool',{target:client.target,name,args,raw,error,expectedError:expectError});throw new Error(client.target+' '+name+' unexpected error='+JSON.stringify(body));}
 event('tool',{target:client.target,name,args,body,error,elapsed_ms:Number((performance.now()-start).toFixed(3))});
 return body;
}
async function rawTool(client,name,args){
 const started=performance.now(),raw=await client.rpc('tools/call',{name,arguments:args});
 const obj=raw.result,text=obj?.content?.find(x=>x.type==='text')?.text;
 let body;try{body=JSON.parse(text??'null');}catch{body={text};}
 const error=Boolean(raw.error||obj?.isError===true); metrics.wireCalls++;event('tool',{target:client.target,name,args,body,error,elapsed_ms:Number((performance.now()-started).toFixed(3))});
 return {body,error};
}
const clients=[]; let failure=null,result=null;
try{
 for(let i=0;i<3;i++)clients.push(await launch(i));
 const write=async(client,content,more={})=>await tool(client,'memory_write',{content,...more});
 const link=(client,from,to)=>rawTool(client,'memory_link',{from,to,kind:'REPLACED_BY'});
 const a=await write(clients[0],'Synthetic A');const b=await write(clients[1],'Synthetic B');
 if(scenario==='cycle'){
  // Prime both process-local redirect caches independently using unrelated version links.
  const warm=[];
  for(let i=0;i<4;i++)warm.push(await write(clients[2],'Synthetic warm '+i));
  assert.equal((await link(clients[0],warm[0].id,warm[1].id)).error,false);
  assert.equal((await link(clients[1],warm[2].id,warm[3].id)).error,false);
  const outcomes=await Promise.all([link(clients[0],a.id,b.id),link(clients[1],b.id,a.id)]);
  const read=new Database(db,{readonly:true,fileMustExist:true});
  const edgeRows=read.prepare("select from_id,to_id from memory_edges where (from_id=? and to_id=?) or (from_id=? and to_id=?)").all(a.id,b.id,b.id,a.id);
  const redirectRows=read.prepare("select from_id,to_id from memory_redirects where (from_id=? and to_id=?) or (from_id=? and to_id=?)").all(a.id,b.id,b.id,a.id);
  read.close();result={outcomes,edgeRows,redirectRows,expected:'one succeeds, opposite cycle rolls back',passed:outcomes.filter(x=>!x.error).length===1&&edgeRows.length===1&&redirectRows.length===1};
 }else if(scenario==='rollback-edge'){
  const edge=(await link(clients[0],a.id,b.id)).body;
  const rollback=await rawTool(clients[1],'memory_manage',{op:'rollback',commit_id:edge.commit.id});
  const read=new Database(db,{readonly:true,fileMustExist:true});
  const edgeRows=read.prepare("select from_id,to_id from memory_edges").all();
  const redirectRows=read.prepare("select from_id,to_id from memory_redirects").all();read.close();
  result={edge,rollback,edgeRows,redirectRows,expected:'no edge or redirect after rollback of direct link',passed:!rollback.error&&edgeRows.length===0&&redirectRows.length===0};
 }else if(scenario==='nested-link'){
  const writeResult=await rawTool(clients[0],'memory_write',{content:'Synthetic C',links:[{to:b.id,kind:'REPLACED_BY'}],request_id:'nested'});
  const read=new Database(db,{readonly:true,fileMustExist:true});
  const edgeRows=read.prepare("select from_id,to_id from memory_edges").all();
  const redirectRows=read.prepare("select from_id,to_id from memory_redirects").all();read.close();
  result={writeResult,edgeRows,redirectRows,expected:'one edge and matching redirect',passed:!writeResult.error&&edgeRows.length===1&&redirectRows.length===1};
 }else throw new Error('unknown scenario');
}catch(err){failure=String(err.stack??err);event('failure',{error:failure});}
finally{for(const c of clients){try{await c.stop();}catch(err){failure??=String(err);}}}
const summary={scenario,metrics,result,failure};writeFileSync(summaryPath,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));process.exitCode=failure||!result?.passed?1:0;
