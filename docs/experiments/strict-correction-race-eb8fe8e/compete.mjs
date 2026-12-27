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
const metrics={groups:0,writes:0,replays:0,latestReads:0,historicalReads:0,chainReads:0,raceContenders:0,raceWinners:0,raceStrictLosers:0,loserKeyRetries:0,restarts:0,restartChecks:0,wireCalls:0};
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
async function compete(client,args){
 const startedAt=now(),start=performance.now(),raw=await client.rpc('tools/call',{name:'memory_write',arguments:args});
 const obj=raw.result,text=obj?.content?.find(x=>x.type==='text')?.text;
 let body;try{body=JSON.parse(text??'null');}catch{body={text};}
 const error=Boolean(raw.error||obj?.isError===true),errorKind=raw.error?'jsonrpc_error':obj?.isError===true?'tool_error':null;
 metrics.wireCalls++;metrics.raceContenders++;
 event('race_result',{target:client.target,args,body,error,errorKind,startedAt,elapsed_ms:Number((performance.now()-start).toFixed(3))});
 return {target:client.target,args,body,error,errorKind};
}
const clients=[];let failed=null,last=null;const started=performance.now(),deadline=started+seconds*1000;
let nextRestart=started+60_000;const acceptedKeys=new Set();const winnerCounts={codex:0,'claude-code':0,gemini:0};
try{
 for(let i=0;i<3;i++)clients.push(await launch(i));
 while(performance.now()<deadline){
  const n=metrics.groups,cycleStart=performance.now(),initial=n%3,topic='race-'+String(n).padStart(6,'0'),valid=Date.now()-2500;
  const oldAt=new Date(valid).toISOString(),newAt=new Date(valid+1000).toISOString(),historyAt=new Date(valid+500).toISOString();
  const oldArgs={content:'Synthetic '+topic+' baseline limit is 12 units',topic,valid_from:oldAt,request_id:'old-'+n};
  const old=await tool(clients[initial],'memory_write',oldArgs);assert.equal(old.content,oldArgs.content);metrics.writes++;acceptedKeys.add(oldArgs.request_id);
  // All three subprocess requests are dispatched before awaiting any response.
  const args=targets.map((target,i)=>({content:'Synthetic '+topic+' correction from '+target+' sets limit to '+(29+i)+' units',topic,valid_from:newAt,request_id:'race-'+n+'-'+target,replaces:[old.id],strict_replaces:true}));
  event('race_dispatch',{group:n,predecessor:old.id,keys:args.map(x=>x.request_id)});
  const order=[0,1,2].map(i=>(i+n)%3); // rotate dispatch order to avoid privileging a fixed client
  const outcomes=await Promise.all(order.map(i=>compete(clients[i],args[i])));
  const winners=outcomes.filter(x=>!x.error),losers=outcomes.filter(x=>x.error);
  assert.equal(winners.length,1,'race must have exactly one successful tool response: '+JSON.stringify(outcomes));assert.equal(losers.length,2);
  for(const loser of losers){
   assert.equal(loser.errorKind,'tool_error','loser must be normal tool error, not transport/protocol failure');
   assert.match(loser.body.error,/strict_replaces.*predecessor already invalidated/);
   metrics.raceStrictLosers++;
  }
  const winner=winners[0],correction=winner.body,correctionArgs=winner.args;
  assert.equal(correction.content,correctionArgs.content);assert.deepEqual(correction.superseded,[old.id]);assert.deepEqual(correction.replacement_outcomes,[{id:old.id,status:'superseded'}]);
  acceptedKeys.add(correctionArgs.request_id);metrics.writes++;metrics.raceWinners++;winnerCounts[winner.target]++;
  for(const loser of losers){
   const client=clients.find(c=>c.target===loser.target);
   assert.deepEqual(await tool(client,'memory_write',correctionArgs),correction);metrics.replays++;
   const rejected=await tool(client,'memory_write',loser.args,true);assert.match(rejected.error,/strict_replaces.*predecessor already invalidated/);metrics.loserKeyRetries++;
  }
  const reader=clients.find(c=>c.target===losers[0].target);
  const query={query:topic+' limit',topic,mode:'lexical',top_k:10};
  const latest=await tool(reader,'memory_search',query);assert.deepEqual(latest.ranked.map(x=>x.id),[correction.id]);metrics.latestReads++;
  const historical=await tool(reader,'memory_search',{...query,as_of:historyAt});assert.deepEqual(historical.ranked.map(x=>x.id),[old.id]);metrics.historicalReads++;
  const history=await tool(reader,'memory_history',{id:old.id,follow_replacements:true});assert.equal(history.versions.length,2);assert.deepEqual(new Set(history.versions.map(x=>x.id)),new Set([old.id,correction.id]));metrics.chainReads++;
  last={old,correction,correctionArgs,query};metrics.groups++;event('race_verified',{group:n,winner:winner.target,winningKey:correctionArgs.request_id,loserKeys:losers.map(x=>x.args.request_id),oldId:old.id,winnerId:correction.id,winnerCommit:correction.commit.id});
  if(performance.now()>=nextRestart){
   const i=metrics.restarts%3,prior=clients[i].pid;await clients[i].stop();clients[i]=await launch(i);assert.notEqual(clients[i].pid,prior);
   assert.deepEqual(await tool(clients[i],'memory_write',last.correctionArgs),last.correction);metrics.replays++;metrics.restartChecks++;
   const read=await tool(clients[i],'memory_search',last.query);assert.deepEqual(read.ranked.map(x=>x.id),[last.correction.id]);metrics.latestReads++;
   const chain=await tool(clients[i],'memory_history',{id:last.old.id,follow_replacements:true});assert.deepEqual(new Set(chain.versions.map(x=>x.id)),new Set([last.old.id,last.correction.id]));metrics.chainReads++;
   metrics.restarts++;event('restart_verified',{target:targets[i],fromPid:prior,toPid:clients[i].pid,metrics});nextRestart+=60_000;
  }
  if(metrics.groups%10===0)console.log(JSON.stringify({elapsed_s:Math.floor((performance.now()-started)/1000),...metrics,winnerCounts}));
  const wait=Math.max(0,3750-(performance.now()-cycleStart));if(wait)await new Promise(r=>setTimeout(r,wait));
 }
 if(seconds>=300)assert.ok(metrics.groups>=60,'need at least 60 complete competition groups');
}catch(err){failed=String(err.stack??err);event('failure',{error:failed,metrics});}
finally{for(const client of clients){try{await client.stop();}catch(err){failed??=String(err);}}}
let integrity=null;
try{
 if(existsSync(db)){
  const sqlite=new Database(db,{readonly:true,fileMustExist:true});
  try{
   const val=(sql)=>sqlite.prepare(sql).get().n;
   integrity={integrity_check:sqlite.pragma('integrity_check'),foreign_key_check:sqlite.pragma('foreign_key_check'),nodes:val('select count(*) n from memory_nodes'),live:val('select count(*) n from memory_nodes where invalidated_at is null'),closed:val('select count(*) n from memory_nodes where invalidated_at is not null'),commits:val('select count(*) n from memory_commits'),receipts:val('select count(*) n from memory_write_requests'),replacement_edges:val("select count(*) n from memory_edges where kind='REPLACED_BY'")};
   const actualKeys=new Set(sqlite.prepare('select request_id from memory_write_requests').all().map(x=>x.request_id));assert.deepEqual(actualKeys,acceptedKeys,'only original and winner keys may have durable receipts');
   assert.deepEqual(integrity.integrity_check,[{integrity_check:'ok'}]);assert.deepEqual(integrity.foreign_key_check,[]);assert.equal(integrity.nodes,metrics.groups*2);assert.equal(integrity.live,metrics.groups);assert.equal(integrity.closed,metrics.groups);assert.equal(integrity.commits,metrics.groups*2);assert.equal(integrity.receipts,metrics.groups*2);assert.equal(integrity.replacement_edges,metrics.groups);
  }finally{sqlite.close();}
 }
}catch(err){failed??=String(err.stack??err);}
const summary={commit:'eb8fe8e16f0137b44d2e58b19442747dc77a04a3',scope:'Three competing installed stdio launchers exported for Codex/Claude Code/Gemini on separate synthetic DB; no actual AI sessions/model/REST',targets,duration_requested_s:seconds,elapsed_s:Number(((performance.now()-started)/1000).toFixed(3)),metrics,winnerCounts,integrity,log_sha256:createHash('sha256').update(readFileSync(log)).digest('hex'),passed:failed===null,error:failed};
writeFileSync(summaryPath,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));process.exitCode=failed?1:0;
