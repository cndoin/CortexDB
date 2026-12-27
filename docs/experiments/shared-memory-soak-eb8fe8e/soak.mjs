import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';

const [consumerArg,workArg, secondsArg='600'] = process.argv.slice(2);
const consumer=resolve(consumerArg), work=resolve(workArg), seconds=Number(secondsArg);
assert.ok(Number.isFinite(seconds)&&seconds>=1);
mkdirSync(work,{recursive:true});
const home=join(work,'home'), db=join(work,'shared-synthetic.db'), log=join(work,'wire-events.jsonl'), summaryPath=join(work,'summary.json');
assert.ok(!existsSync(db)&&!existsSync(log),'Use a fresh output directory');
mkdirSync(home); const cli=join(consumer,'node_modules/@cndoin/cortexdb/dist/cli.js');
const require=createRequire(join(consumer,'package.json'));
const Database=require('better-sqlite3');
const targets=['codex','claude-code','gemini'];
const env={HOME:home,USERPROFILE:home,NO_COLOR:'1',CORTEXDB_NEURAL:'0',PATH:process.env.PATH??'',NODE_ENV:'production'};
const now=()=>new Date().toISOString();
const metrics={cycles:0,writes:0,replays:0,latestReads:0,historicalReads:0,chainReads:0,strictStaleRejected:0,restarts:0,restartChecks:0,wireCalls:0};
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
 writeFileSync(join(work,t+(t==='codex'?'.toml':'.json')),r.stdout);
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
const clients=[];let failed=null,last=null;const started=performance.now(), deadline=started+seconds*1000;
let nextRestart=started+60_000;
try{
 // Serial initialization avoids simultaneous first-time schema creation.
 for(let i=0;i<3;i++)clients.push(await launch(i));
 while(performance.now()<deadline){
  const n=metrics.cycles, a=n%3,b=(n+1)%3,c=(n+2)%3, cycleStart=performance.now();
  const topic='synthetic-shared-'+String(n).padStart(6,'0'), valid=Date.now()-2500;
  const oldAt=new Date(valid).toISOString(),newAt=new Date(valid+1000).toISOString(),historyAt=new Date(valid+500).toISOString();
  const oldArgs={content:'Synthetic '+topic+' calibration limit is 12 units',topic,valid_from:oldAt,request_id:'old-'+n};
  const old=await tool(clients[a],'memory_write',oldArgs);assert.equal(old.content,oldArgs.content);assert.ok(old.id&&old.commit?.id);metrics.writes++;
  const correctionArgs={content:'Synthetic '+topic+' calibration limit is 29 units',topic,valid_from:newAt,request_id:'new-'+n,replaces:[old.id],strict_replaces:true};
  const correction=await tool(clients[b],'memory_write',correctionArgs);assert.equal(correction.content,correctionArgs.content);assert.deepEqual(correction.superseded,[old.id]);assert.deepEqual(correction.replacement_outcomes,[{id:old.id,status:'superseded'}]);metrics.writes++;
  const query={query:topic+' calibration limit',topic,mode:'lexical',top_k:10};
  const latest=await tool(clients[c],'memory_search',query);
  assert.ok(latest.ranked.some(x=>x.id===correction.id));assert.ok(!latest.ranked.some(x=>x.id===old.id));metrics.latestReads++;
  const historical=await tool(clients[a],'memory_search',{...query,as_of:historyAt});
  assert.ok(historical.ranked.some(x=>x.id===old.id));assert.ok(!historical.ranked.some(x=>x.id===correction.id));metrics.historicalReads++;
  const history=await tool(clients[c],'memory_history',{id:old.id,follow_replacements:true});
  assert.ok(history.versions.some(x=>x.id===old.id));assert.ok(history.versions.some(x=>x.id===correction.id));metrics.chainReads++;
  const replay=await tool(clients[a],'memory_write',correctionArgs);assert.deepEqual(replay,correction);metrics.replays++;
  const replayOld=await tool(clients[c],'memory_write',oldArgs);assert.deepEqual(replayOld,old);metrics.replays++;
  if(n%10===0){const rejected=await tool(clients[c],'memory_write',{...correctionArgs,content:'Synthetic '+topic+' stale branch',request_id:'stale-'+n},true);assert.match(rejected.error,/strict_replaces.*predecessor already invalidated/);metrics.strictStaleRejected++;}
  last={oldArgs,old,correctionArgs,correction,query};metrics.cycles++;
  if(performance.now()>=nextRestart){
   const index=metrics.restarts%3,prior=clients[index].pid;await clients[index].stop();clients[index]=await launch(index);assert.notEqual(clients[index].pid,prior);
   const restartedReplay=await tool(clients[index],'memory_write',last.correctionArgs);assert.deepEqual(restartedReplay,last.correction);metrics.replays++;metrics.restartChecks++;
   const latestRestart=await tool(clients[index],'memory_search',last.query);assert.ok(latestRestart.ranked.some(x=>x.id===last.correction.id));assert.ok(!latestRestart.ranked.some(x=>x.id===last.old.id));metrics.latestReads++;
   metrics.restarts++;event('restart_verified',{target:targets[index],fromPid:prior,toPid:clients[index].pid,metrics});nextRestart+=60_000;
  }
  if(metrics.cycles%30===0) console.log(JSON.stringify({elapsed_s:Math.floor((performance.now()-started)/1000),...metrics}));
  const wait=Math.max(0, 1000-(performance.now()-cycleStart));if(wait)await new Promise(r=>setTimeout(r,wait));
 }
}catch(err){failed=String(err.stack??err);event('failure',{error:failed,metrics});}
finally{for(const client of clients){try{await client.stop();}catch(err){failed??=String(err);}}}
let integrity=null;
try{
 if(existsSync(db)){
  const sqlite=new Database(db,{readonly:true,fileMustExist:true});
  try{
   const val=(sql)=>sqlite.prepare(sql).get().n;
   integrity={quick_check:sqlite.pragma('quick_check'),foreign_key_check:sqlite.pragma('foreign_key_check'),
    nodes:val('select count(*) n from memory_nodes'),live:val('select count(*) n from memory_nodes where invalidated_at is null'),closed:val('select count(*) n from memory_nodes where invalidated_at is not null'),commits:val('select count(*) n from memory_commits'),receipts:val('select count(*) n from memory_write_requests'),replacement_edges:val("select count(*) n from memory_edges where kind='REPLACED_BY'"),tables:sqlite.prepare("select name from sqlite_master where type='table' order by name").all().map(x=>x.name)};
   assert.deepEqual(integrity.quick_check,[{quick_check:'ok'}]);assert.deepEqual(integrity.foreign_key_check,[]);assert.equal(integrity.nodes,metrics.cycles*2);assert.equal(integrity.live,metrics.cycles);assert.equal(integrity.closed,metrics.cycles);assert.equal(integrity.commits,metrics.cycles*2);assert.equal(integrity.receipts,metrics.cycles*2);assert.equal(integrity.replacement_edges,metrics.cycles);
  }finally{sqlite.close();}
 }
}catch(err){failed??=String(err.stack??err);}
const summary={commit:'eb8fe8e16f0137b44d2e58b19442747dc77a04a3',consumer,scope:'three independent installed stdio CortexDB processes configured via generated Codex/Claude Code/Gemini CLI fragments; no native AI GUI/sign-in/model calls',targets,duration_requested_s:seconds,elapsed_s:Number(((performance.now()-started)/1000).toFixed(3)),metrics,integrity,log_sha256:createHash('sha256').update(readFileSync(log)).digest('hex'),passed:failed===null,error:failed};
writeFileSync(summaryPath,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));process.exitCode=failed?1:0;
