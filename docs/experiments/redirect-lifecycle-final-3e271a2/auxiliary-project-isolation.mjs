import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,appendFileSync,readFileSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';
const [repoArg,rootArg]=process.argv.slice(2),repo=resolve(repoArg),root=resolve(rootArg);
mkdirSync(root,{recursive:true});const log=join(root,'events.jsonl');assert.ok(!existsSync(log));
const home=join(root,'home');mkdirSync(home);
const scopes=[['team','alpha'],['team','beta'],['other','alpha']];
const credentials=scopes.map(([tenant,project])=>({tenant,project,admin:randomBytes(32).toString('hex'),reader:randomBytes(32).toString('hex')}));
const config={root:'stores',auditLog:'audit.jsonl',projects:credentials.map(({tenant,project,admin,reader})=>({tenant,project,tokens:[{role:'admin',sha256:createHash('sha256').update(admin).digest('hex')},{role:'reader',sha256:createHash('sha256').update(reader).digest('hex')}]}))};
const configPath=join(root,'tenancy.json');writeFileSync(configPath,JSON.stringify(config),{mode:0o600});
const env={HOME:home,USERPROFILE:home,PATH:process.env.PATH??'',NO_COLOR:'1',NODE_ENV:'production',CORTEXDB_NEURAL:'0',CORTEXDB_TENANCY_FILE:configPath};
const cli=join(repo,'dist/cli.js');
function event(type,data){appendFileSync(log,JSON.stringify({at:new Date().toISOString(),type,...data})+'\n');}
async function startServer(name){
 const child=spawn(process.execPath,[cli,'serve','--host','127.0.0.1','--port','0'],{env,cwd:root,stdio:['ignore','pipe','pipe']});
 const close=new Promise(resolve=>child.on('close',(code,signal)=>{event('server_closed',{name,code,signal});resolve();}));
 const rl=createInterface({input:child.stdout}); child.stderr.resume();
 const port=await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('server ready timeout')),15000);
  rl.on('line',line=>{const m=/http:\/\/127\.0\.0\.1:(\d+)/.exec(line);if(m){clearTimeout(timer);resolve(Number(m[1]));}});
  child.on('error',e=>{clearTimeout(timer);reject(e);});child.on('close',()=>{clearTimeout(timer);reject(new Error('server exited before ready'));});
 });
 event('server_ready',{name});
 return {name,port,stop:async()=>{child.kill('SIGTERM');let timer;await Promise.race([close,new Promise(resolve=>timer=setTimeout(resolve,4000))]);clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await close;}rl.close();}};
}
async function request(server,index,route,body,role='admin',scopeOverride){
 const credential=credentials[index],hdr={authorization:'Bearer '+credential[role],'content-type':'application/json','x-cortexdb-tenant':scopeOverride?.[0]??credential.tenant,'x-cortexdb-project':scopeOverride?.[1]??credential.project};
 const response=await fetch('http://127.0.0.1:'+server.port+'/v1/'+route,{method:'POST',headers:hdr,body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 const text=await response.text();let payload;try{payload=JSON.parse(text);}catch{payload={};}
 event('request',{server:server.name,scope:scopes[index],role,assertedScope:scopeOverride??scopes[index],route,body,status:response.status,payload});
 return {status:response.status,payload};
}
const ok=r=>{assert.equal(r.status,200,JSON.stringify(r.payload));return r.payload.result;};
const servers=[];let failure=null,metrics={scopes:3,initialWrites:0,corrections:0,replays:0,scopeDenials:0,readerDenials:0,foreignStrictRejections:0,foreignLinkRejections:0,foreignEraseMisses:0,searchChecks:0,restarts:0};
const begin=performance.now();
try{
 servers.push(await startServer('one'),await startServer('two'));
 const topics='same-topic',base=Date.now()-2500,initialArgs=scopes.map(([t,p])=>({content:'Synthetic scope '+t+'/'+p+' calibration 12',topic:topics,valid_from:new Date(base).toISOString(),request_id:'same-key'}));
 const originals=await Promise.all(initialArgs.map((args,i)=>request(servers[i%2],i,'write',args).then(ok)));metrics.initialWrites+=3;
 assert.equal(new Set(originals.map(x=>x.id)).size,3);
 const corrections=[];
 for(let i=0;i<3;i++){
  const foreign=(i+1)%3;
  const scopeDenied=await request(servers[i%2],i,'search',{query:'Synthetic',topic:topics},'admin',scopes[foreign]);assert.equal(scopeDenied.status,403);metrics.scopeDenials++;
  const link=await request(servers[i%2],i,'link',{from:originals[i].id,to:originals[foreign].id,kind:'SUPPORTS'});assert.ok([400,404,409].includes(link.status),JSON.stringify(link));metrics.foreignLinkRejections++;
  const strict=await request(servers[(i+1)%2],i,'write',{content:'Synthetic invalid foreign correction',topic:topics,valid_from:new Date(base+1000).toISOString(),request_id:'bad-foreign',strict_replaces:true,replaces:[originals[foreign].id]});assert.ok([400,409].includes(strict.status),JSON.stringify(strict));metrics.foreignStrictRejections++;
  const erase=ok(await request(servers[i%2],i,'manage',{op:'erase',ids:[originals[foreign].id],confirm:true}));assert.deepEqual(erase.not_found,[originals[foreign].id]);assert.equal(erase.erased.length,0);metrics.foreignEraseMisses++;
  for(const [route,body] of [['write',{content:'Synthetic denied reader',request_id:'denied-reader'}],['manage',{op:'erase',ids:[originals[i].id],confirm:true}]]){
   assert.equal((await request(servers[i%2],i,route,body,'reader')).status,403);metrics.readerDenials++;
  }
  const args={content:'Synthetic scope '+scopes[i].join('/')+' calibration 29',topic:topics,valid_from:new Date(base+1000).toISOString(),request_id:'same-correction',strict_replaces:true,replaces:[originals[i].id]};
  corrections.push(args);
 }
 const winners=await Promise.all(corrections.map((args,i)=>request(servers[(i+1)%2],i,'write',args).then(ok)));metrics.corrections+=3;
 async function searchAll(){
  for(let i=0;i<3;i++){
   for(const [role,coordinate,id] of [['reader',null,winners[i].id],['admin',new Date(base+500).toISOString(),originals[i].id]]){
    const body={query:'Synthetic scope calibration',topic:topics,mode:'lexical',top_k:10,...(coordinate?{as_of:coordinate}:{})};
    const result=ok(await request(servers[i%2],i,'search',body,role));assert.deepEqual(result.ranked.map(x=>x.id),[id]);metrics.searchChecks++;
   }
  }
 }
 await searchAll();
 for(let i=0;i<3;i++){assert.deepEqual(ok(await request(servers[i%2],i,'write',corrections[i])),winners[i]);metrics.replays++;}
 await servers[0].stop();servers[0]=await startServer('one-restarted');metrics.restarts++;
 for(let i=0;i<3;i++){assert.deepEqual(ok(await request(servers[0],i,'write',corrections[i])),winners[i]);metrics.replays++;}
 await searchAll();
}catch(err){failure=String(err.stack??err);event('failure',{error:failure});}
finally{for(const s of servers)await s.stop();}
let integrity=[];
try{
 const require=createRequire(join(repo,'package.json')),Database=require('better-sqlite3');
 for(const [tenant,project] of scopes){
  const d=new Database(join(root,'stores','tenant-'+tenant,'project-'+project,'memory.db'),{readonly:true,fileMustExist:true});
  try{
   const rows=d.prepare('select content,invalidated_at from memory_nodes order by id').all();
   assert.equal(rows.length,2);assert.ok(rows.every(r=>r.content.includes(tenant+'/'+project)));
   const keys=d.prepare('select request_id from memory_write_requests order by request_id').pluck().all();assert.deepEqual(keys,['same-correction','same-key']);
   assert.equal(d.prepare('select count(*) as n from memory_commits').pluck().get(),2);
   assert.equal(d.prepare('select count(*) as n from memory_edges').pluck().get(),1);
   assert.deepEqual(d.pragma('integrity_check'),[{integrity_check:'ok'}]);assert.deepEqual(d.pragma('foreign_key_check'),[]);
   integrity.push({scope:[tenant,project],nodes:2,commits:2,receipts:2,edges:1,integrity:'ok',fk:'ok'});
  }finally{d.close();}
 }
}catch(err){failure??=String(err.stack??err);}
const summary={commit:'f9b21bfee4bbd53fc6f853da9ea87ee67c8c9f67',scope:'two compiled loopback REST processes sharing tenancy configuration, three project/tenant scopes, synthetic only',metrics,integrity,elapsed_s:Number(((performance.now()-begin)/1000).toFixed(3)),passed:failure===null,error:failure,log_sha256:createHash('sha256').update(readFileSync(log)).digest('hex')};writeFileSync(join(root,'summary.json'),JSON.stringify(summary,null,2)+'\n');console.log(JSON.stringify(summary));process.exitCode=failure?1:0;
