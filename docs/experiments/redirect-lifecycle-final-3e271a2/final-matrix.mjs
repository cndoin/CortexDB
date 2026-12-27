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
const metrics={wireCalls:0,eraseReplayGroups:0,eraseStrictGroups:0,rollbackGroups:0,importEraseGroups:0,successfulBeforeEraseReplays:0,afterEraseReplaysRejected:0,linkBeforeEraseAccepted:0,linkAfterEraseRejected:0,strictBeforeEraseAccepted:0,strictAfterEraseRejected:0,replayBeforeRollbackAccepted:0,replayAfterRollbackRejected:0,importCrossVisibility:0,lockRetries:0,restarts:0};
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
const clients=[];let failure=null;const GROUPS=Number(scenario||'10'),allErased=new Set(),allRolledBack=new Set();
const peerChecks=[];
const raw=(i,n,a)=>rawTool(clients[i],n,a);
const write=(i,args)=>tool(clients[i],'memory_write',args);
const manage=(i,args)=>raw(i,'memory_manage',args);
const reject=(r,expected)=>{assert.equal(r.error,true,JSON.stringify(r));assert.match(String(r.body.error),expected);};
const sql=new Database(db,{timeout:12000});
function scalar(query,...args){return sql.prepare(query).pluck().get(...args);}
function verifyMissing(id){
 assert.equal(scalar('select count(*) from memory_nodes where id=?',id),0);
 assert.equal(scalar('select count(*) from memory_edges where from_id=? or to_id=?',id,id),0);
 assert.equal(scalar('select count(*) from memory_redirects where from_id=? or to_id=?',id,id),0);
 assert.equal(scalar('select count(*) from memory_fts where id=?',id),0);
}
function verifyErased(id,key){
 verifyMissing(id);allErased.add(id);
 assert.equal(scalar('select count(*) from memory_erased_ids where id=?',id),1);
 assert.equal(scalar('select fingerprint from memory_write_requests where request_id=?',key),'privacy-erased');
 assert.equal(scalar("select count(*) from commit_ops where target_id=? and target_kind='node' and ((before_json IS NOT NULL and before_json <> '{\"erased\":true}') or (after_json IS NOT NULL and after_json <> '{\"erased\":true}'))",id),0);
}
async function search(i,topic,as_of){
 const args={query:topic+' synthetic limit',topic,mode:'lexical',top_k:30,...(as_of?{as_of}:{})};
 return (await tool(clients[i],'memory_search',args)).ranked.map(x=>x.id);
}
function prepare(topic,label,key,valid_from=new Date(Date.now()-2500).toISOString()){
 return{content:topic+' synthetic limit '+label,topic,valid_from,request_id:key};
}
async function cliCall(args){
 return await new Promise((resolve,reject)=>{
  const c=spawn(process.execPath,[cli,...args],{cwd:work,env,stdio:['ignore','pipe','pipe']});
  let out='',err='';c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);
  const timeout=setTimeout(()=>{c.kill('SIGKILL');reject(new Error('CLI timed out'));},20000);
  c.on('error',e=>{clearTimeout(timeout);reject(e);});
  c.on('close',code=>{clearTimeout(timeout);resolve({code,out,err});});
 });
}
const begin=performance.now();
try{
 for(let i=0;i<3;i++)clients.push(await launch(i));
 for(let n=0;n<GROUPS;n++){
  const topic='erase-replay-'+n,a=prepare(topic,'private initial','old-'+topic),old=await write(0,a);
  const peer=await write(1,prepare('peer-'+topic,'peer','peer-'+topic));
  for(let i=0;i<3;i++)assert.ok((await search(i,topic)).includes(old.id));
  const order=n%3;
  const tasks=[
   ()=>manage(0,{op:'erase',ids:[old.id],confirm:true}),
   ()=>raw(1,'memory_write',a),
   ()=>raw(2,'memory_link',{from:old.id,to:peer.id,kind:'SUPPORTS'}),
  ];
  const out=await Promise.all([0,1,2].map(i=>tasks[(i+order)%3]()).map(async(p,i)=>({index:(i+order)%3,r:await p})));
  const [erasure,replay,link]=[0,1,2].map(i=>out.find(x=>x.index===i).r);
  assert.equal(erasure.error,false);assert.equal(erasure.body.erased.length,1);
  if(replay.error){reject(replay,/privacy-erased/);metrics.afterEraseReplaysRejected++;}
  else {assert.deepEqual(replay.body,old);metrics.successfulBeforeEraseReplays++;}
  if(link.error){reject(link,/no node/);metrics.linkAfterEraseRejected++;}
  else {assert.equal(link.body.created,true);metrics.linkBeforeEraseAccepted++;}
  const before=scalar('select count(*) from memory_commits');
  reject(await raw(1,'memory_write',a),/privacy-erased/);
  reject(await raw(2,'memory_write',{...a,content:topic+' other synthetic'}),/privacy-erased/);
  assert.equal(scalar('select count(*) from memory_commits'),before);
  for(let i=0;i<3;i++)assert.ok(!(await search(i,topic)).includes(old.id));
  verifyErased(old.id,a.request_id);metrics.eraseReplayGroups++;
 }
 for(let n=0;n<GROUPS;n++){
  const topic='erase-strict-'+n,t=Date.now()-2500,oldArgs=prepare(topic,'initial','old-'+topic,new Date(t).toISOString()),old=await write(0,oldArgs);
  const corr={...prepare(topic,'corrected','new-'+topic,new Date(t+1000).toISOString()),replaces:[old.id],strict_replaces:true};
  const tasks=[()=>manage(1,{op:'erase',ids:[old.id],include_chain:true,confirm:true}),()=>raw(2,'memory_write',corr)];
  const results=await Promise.all([n%2,(n+1)%2].map(i=>tasks[i]()).map(async(p,i)=>({idx:(i+n)%2,r:await p})));
  const erase=results.find(x=>x.idx===0).r,correction=results.find(x=>x.idx===1).r;
  assert.equal(erase.error,false);assert.equal(erase.body.erased.length,1);
  if(correction.error){
   reject(correction,/strict_replaces.*not found/);
   assert.equal(scalar('select count(*) from memory_write_requests where request_id=?',corr.request_id),0);
   metrics.strictAfterEraseRejected++;
  }else{
   assert.deepEqual(correction.body.superseded,[old.id]);verifyErased(correction.body.id,corr.request_id);
   reject(await raw(0,'memory_write',corr),/privacy-erased/);metrics.strictBeforeEraseAccepted++;
  }
  verifyErased(old.id,oldArgs.request_id);reject(await raw(2,'memory_write',oldArgs),/privacy-erased/);
  for(let i=0;i<3;i++)assert.deepEqual(await search(i,topic),[]);
  metrics.eraseStrictGroups++;
 }
 for(let n=0;n<GROUPS;n++){
  const topic='rollback-'+n,t=Date.now()-2500,oldArgs=prepare(topic,'initial','old-'+topic,new Date(t).toISOString()),old=await write(0,oldArgs);
  const corr={...prepare(topic,'corrected','new-'+topic,new Date(t+1000).toISOString()),replaces:[old.id],strict_replaces:true},next=await write(1,corr);
  assert.deepEqual(await search(2,topic),[next.id]);
  const tasks=[()=>manage(0,{op:'rollback',commit_id:next.commit.id}),()=>raw(1,'memory_write',corr),()=>search(2,topic)];
  const r=await Promise.all([0,1,2].map(i=>tasks[(i+n)%3]()).map(async(p,i)=>({idx:(i+n)%3,r:await p})));
  const roll=r.find(x=>x.idx===0).r,replay=r.find(x=>x.idx===1).r,observed=r.find(x=>x.idx===2).r;
  assert.equal(roll.error,false);assert.equal(roll.body.undone,1);
  if(replay.error){reject(replay,/rolled-back write/);metrics.replayAfterRollbackRejected++;}else{assert.deepEqual(replay.body,next);metrics.replayBeforeRollbackAccepted++;}
  assert.ok(observed.length===1&&[old.id,next.id].includes(observed[0]));
  reject(await raw(2,'memory_write',corr),/rolled-back write/);verifyMissing(next.id);allRolledBack.add(next.id);
  assert.equal(scalar('select count(*) from memory_ids where id=?',next.id),1);
  for(let i=0;i<3;i++)assert.deepEqual(await search(i,topic),[old.id]);
  metrics.rollbackGroups++;
 }
 for(let n=0;n<Math.max(3,Math.floor(GROUPS/2));n++){
  const topic='import-race-'+n,oldArgs=prepare(topic,'synthetic erased','old-'+topic),old=await write(0,oldArgs);
  const peer=await write(1,prepare('peer-'+topic,'retained','peer-'+topic));
  await tool(clients[0],'memory_link',{from:old.id,to:peer.id,kind:'SUPPORTS'});
  const path=join(work,'snapshot-'+n+'.json');
  const exported=await cliCall(['db-export',path,'--db',db]);assert.equal(exported.code,0,exported.err);
  const doc=JSON.parse(readFileSync(path,'utf8'));const ids=new Set([old.id,peer.id]);doc.nodes=doc.nodes.filter(x=>ids.has(x.id));doc.edges=doc.edges.filter(x=>ids.has(x.from)&&ids.has(x.to));doc.counts={nodes:doc.nodes.length,edges:doc.edges.length};writeFileSync(path,JSON.stringify(doc));
  const funcs=[()=>manage(1,{op:'erase',ids:[old.id],confirm:true}),()=>cliCall(['db-import',path,'--db',db,'--replace'])];
  const outputs=await Promise.all([n%2,(n+1)%2].map(i=>funcs[i]()).map(async(p,i)=>({idx:(i+n)%2,r:await p})));
  const erase=outputs.find(x=>x.idx===0).r,imported=outputs.find(x=>x.idx===1).r;
  assert.equal(erase.error,false);assert.equal(imported.code,0,imported.err);
  verifyErased(old.id,oldArgs.request_id);reject(await raw(2,'memory_write',oldArgs),/privacy-erased/);
  const again=await cliCall(['db-import',path,'--db',db,'--replace']);assert.equal(again.code,0,again.err);
  verifyErased(old.id,oldArgs.request_id);
  for(let i=0;i<3;i++)assert.deepEqual(await search(i,topic),[]);
  metrics.importEraseGroups++;
 }
 // Cross-process import visibility: new valid replacement chain from a
 // distinct fixture DB; each existing service has warmed search first.
 const external=join(work,'external.db');
 const source=await import(join(consumer,'dist/storage/service.js'));
 const externalService=new source.MemoryService({dbPath:external});
 try{
  const topic='import-visible',valid=Date.now()-2500;
  externalService.upsert({id:'fixture-prior',content:topic+' synthetic limit 12',topic,valid_from:new Date(valid).toISOString()});
  externalService.upsert({id:'fixture-next',content:topic+' synthetic limit 29',topic,valid_from:new Date(valid+1000).toISOString(),replaces:['fixture-prior'],strict_replaces:true});
  const path=join(work,'visibility.json');writeFileSync(path,JSON.stringify(externalService.exportStore()));
  for(let i=0;i<3;i++)assert.deepEqual(await search(i,topic),[]);
  const imported=await cliCall(['db-import',path,'--db',db]);assert.equal(imported.code,0,imported.err);
  for(let i=0;i<3;i++){
   assert.deepEqual(await search(i,topic),['fixture-next']);
   assert.deepEqual(await search(i,topic,new Date(valid+500).toISOString()),['fixture-prior']);
   const graph=await tool(clients[i],'memory_manage',{op:'related',id:'fixture-prior',direction:'out',kinds:['REPLACED_BY']});assert.deepEqual(graph.nodes.map(x=>x.id),['fixture-next']);
   metrics.importCrossVisibility++;
  }
 }finally{externalService.close();}

 // Modern committed coordinate evidence must be authoritative over a
 // corrupted but syntactically valid derived redirect row. Only tamper
 // this fresh synthetic database, then require real verify/rebuild repair.
 const modernTopic='modern-event',time=Date.now()-2500;
 const left=await write(0,prepare(modernTopic,'old','modern-old',new Date(time).toISOString()));
 const right=await write(1,prepare(modernTopic,'new','modern-new',new Date(time+1000).toISOString()));
 await tool(clients[2],'memory_link',{from:left.id,to:right.id,kind:'REPLACED_BY'});
 const verifiedService=new source.MemoryService({dbPath:db});
 try{
  const original=sql.prepare('select * from memory_redirects where from_id=?').get(left.id);
  assert.ok(original);assert.equal(verifiedService.redirects.verify().ok,true);
  sql.prepare('update memory_redirects set effective_at=? where from_id=?').run('2099-01-01T00:00:00.000Z',left.id);
  const detected=verifiedService.redirects.verify();assert.equal(detected.ok,false);
  assert.ok(detected.issues.some(issue=>/coordinate|event|ledger|effective/i.test(issue)),JSON.stringify(detected));
  const rebuild=verifiedService.redirects.rebuild();assert.deepEqual(rebuild.cycles,[]);
  const restored=sql.prepare('select * from memory_redirects where from_id=?').get(left.id);
  assert.deepEqual(restored,original);
  assert.equal(verifiedService.redirects.verify().ok,true);
  assert.equal(verifiedService.redirects.current(left.id,time+1500),right.id);
  event('modern_coordinate_verified',{detected:detected.issues,original,restored,rebuild});
  metrics.modernCoordinateRepair=1;
 }finally{verifiedService.close();}

 // Hold a real write lock longer than the SQLite busy timeout. Failed
 // request must not reserve a durable key; retry after release succeeds once.
 const lockArgs=prepare('locked-write','wait then retry','locked-once');
 sql.exec('BEGIN IMMEDIATE');const locked=raw(0,'memory_write',lockArgs);
 await new Promise(r=>setTimeout(r,6500));sql.exec('COMMIT');
 const lockedResult=await locked;
 if(lockedResult.error){
  reject(lockedResult,/locked|busy/i);assert.equal(scalar('select count(*) from memory_write_requests where request_id=?',lockArgs.request_id),0);
  const committed=await write(1,lockArgs);assert.deepEqual(await write(2,lockArgs),committed);metrics.lockRetries++;
 }else{
  // Some builds can configure a longer busy timeout; record this separately.
  assert.deepEqual(await write(2,lockArgs),lockedResult.body);metrics.lockWaitSucceeded=1;
 }
 for(let i=0;i<3;i++){await clients[i].stop();clients[i]=await launch(i);metrics.restarts++;}
 for(const id of allErased)verifyMissing(id);
 for(const id of allRolledBack)verifyMissing(id);
}catch(err){failure=String(err.stack??err);event('failure',{error:failure,metrics});}
finally{if(sql.inTransaction)sql.exec('ROLLBACK');for(const c of clients){try{await c.stop();}catch(err){failure??=String(err);}}}
let integrity;
try{
 integrity={quick:sql.pragma('quick_check'),full:sql.pragma('integrity_check'),fk:sql.pragma('foreign_key_check'),nodes:scalar('select count(*) from memory_nodes'),commits:scalar('select count(*) from memory_commits'),receipts:scalar('select count(*) from memory_write_requests')};
 assert.deepEqual(integrity.quick,[{quick_check:'ok'}]);assert.deepEqual(integrity.full,[{integrity_check:'ok'}]);assert.deepEqual(integrity.fk,[]);
}catch(err){failure??=String(err.stack??err);}finally{sql.close();}
const summary={commit:spawnSync('git',['-C',consumer,'rev-parse','HEAD'],{encoding:'utf8'}).stdout.trim(),tree:spawnSync('git',['-C',consumer,'rev-parse','HEAD^{tree}'],{encoding:'utf8'}).stdout.trim(),scope:'three compiled stdio processes + CLI portability and independent synthetic SQLite lock; no actual native agent or model',metrics,elapsed_s:Number(((performance.now()-begin)/1000).toFixed(3)),integrity,passed:failure===null,failure,log_sha256:createHash('sha256').update(readFileSync(log)).digest('hex')};
writeFileSync(summaryPath,JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));process.exitCode=failure?1:0;
