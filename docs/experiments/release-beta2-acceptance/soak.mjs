import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {CortexClient} from './installed/node_modules/@cndoin/cortexdb/dist/sdk/client.js';
const root=resolve('final-soak/run');mkdirSync(root,{recursive:true});
const db=join(root,'fixture.db'), cli=resolve('final-soak/installed/node_modules/.bin/cortexdb');
const token='synthetic-soak-test-local', started=performance.now(), runMs=600000, workers=4;
let rest,mcp; const allChildren=[]; const elapsed=[]; const tally={writes:0,corrections:0,conflicts:0,replays:0,currentReads:0,restarts:0,health:0,failed:0,peakRssKiB:{rest:0,mcp:0},rssSamples:0,modelCalls:0};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function launch(role){
 const env={PATH:process.env.PATH,HOME:root,USERPROFILE:root,TMPDIR:root,CORTEXDB_PATH:db,CORTEXDB_HTTP_TOKEN:token,CORTEXDB_HTTP_PORT:'0',CORTEXDB_NEURAL:'0',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'};
 const child=spawn(cli,role==='rest'?['serve','--port','0']:['mcp'],{env,stdio:['ignore','pipe','pipe']});const closed=once(child,'close');allChildren.push({child,closed});
 let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
 const re=role==='rest'?/http:\/\/127\.0\.0\.1:\d+/:/http:\/\/127\.0\.0\.1:\d+\/mcp/;
 const until=performance.now()+25000;while(performance.now()<until&&child.exitCode===null){const m=re.exec(output);if(m)return{child,closed,url:m[0],role};await sleep(25)}throw Error('startup '+role+' '+output);
}
function sample(){
 for(const s of [rest,mcp])if(s){try{const val=Number(/VmRSS:\s+(\d+)/.exec(readFileSync('/proc/'+s.child.pid+'/status','utf8'))[1]);tally.peakRssKiB[s.role]=Math.max(tally.peakRssKiB[s.role],val)}catch{}}
 tally.rssSamples++;
}
async function api(name,payload){const begin=performance.now(); const resp=await fetch(rest.url+'/v1/'+name,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});const body=await resp.json();elapsed.push({kind:name,ms:performance.now()-begin});if(!resp.ok){const e=Error(body?.error??'HTTP '+resp.status);e.status=resp.status;e.code=body?.error_info?.code;throw e}return body.result}
async function timed(kind,fn){const begin=performance.now();try{return await fn()}finally{elapsed.push({kind,ms:performance.now()-begin})}}
async function connect(){rest=await launch('rest');mcp=await launch('mcp');const clients=Array.from({length:workers},()=>new CortexClient({url:mcp.url,token,timeoutMs:15000}));await Promise.all(clients.map(c=>c.initialize()));return clients}
async function close(clients){await Promise.all(clients.map(c=>c.close()));for(const s of [rest,mcp]){s.child.kill('SIGTERM');await s.closed;}rest=mcp=undefined}
const states=[]; let clients;
function mwrite(client,p){return timed('mcp_write',()=>client.write({...p,requestId:p.request_id}))}
function writeVia(client,p,via){return via==='rest'?api('write',p):mwrite(client,p)}
async function round(i){const s=states[i];const n=++s.round;let pair=['a','b'].map((tag)=>({content:'synthetic zircon observatory chain '+i+' revision '+n+' '+tag,topic:'synthetic-chain-'+i,request_id:'soak:'+i+':'+n+':'+tag,replaces:[s.receipt.id],strict_replaces:true}));
 const outcomes=await Promise.allSettled([writeVia(clients[i],pair[0],'rest'),writeVia(clients[i],pair[1],'mcp')]);
 const ok=outcomes.map((x,n)=>x.status==='fulfilled'?n:-1).filter(x=>x>=0);assert.equal(ok.length,1,JSON.stringify(outcomes));
 const winner=ok[0], loser=outcomes[1-winner];assert.equal(loser.status,'rejected');assert.equal(loser.reason.code,'strict_replacement_conflict',String(loser.reason));tally.conflicts++;tally.corrections++;tally.writes++;
 const receipt=outcomes[winner].value;assert.deepEqual(receipt.superseded,[s.receipt.id]);assert.equal(receipt.replacement_outcomes[0].status,'superseded');s.payload=pair[winner];s.receipt=receipt;
 const replay=await writeVia(clients[i],s.payload,winner===0?'mcp':'rest');assert.deepEqual(replay,receipt);tally.replays++;
 const found=await api('search',{query:receipt.content,topic:s.payload.topic,mode:'lexical',top_k:20});assert.ok(found.ranked.some(x=>x.id===receipt.id&&x.content===receipt.content),'missing current '+receipt.id+': '+JSON.stringify(found.ranked)); assert.ok(found.ranked.every(x=>x.id===receipt.id),'returned stale same-topic hit');tally.currentReads++;
}
function summary(){const by={};for(const x of elapsed)(by[x.kind]??=[]).push(x.ms);const lat={};for(const[k,v]of Object.entries(by)){v.sort((a,b)=>a-b);lat[k]={n:v.length,p50:+v[Math.floor((v.length-1)*.5)].toFixed(2),p95:+v[Math.floor((v.length-1)*.95)].toFixed(2),max:+v.at(-1).toFixed(2)}}return{elapsedMs:Math.round(performance.now()-started),...tally,latenciesMs:lat}}
let timer;
try{
 clients=await connect();timer=setInterval(sample,1000);
 for(let i=0;i<workers;i++){const payload={content:'synthetic zircon observatory chain '+i+' revision 0',topic:'synthetic-chain-'+i,request_id:'soak:'+i+':0'};const receipt=await api('write',payload);states.push({round:0,payload,receipt});tally.writes++}
 let cycle=0,lastRestart=performance.now(),deadline=performance.now()+runMs;
 while(performance.now()<deadline){const b=performance.now();await Promise.all(states.map((_,i)=>round(i)));cycle++;
  const health=await fetch(rest.url+'/health',{signal:AbortSignal.timeout(10000)});assert.equal(health.status,200);await health.text();tally.health++;
  if(performance.now()-lastRestart>=45000&&performance.now()+2000<deadline){await close(clients);clients=await connect();tally.restarts+=2;lastRestart=performance.now();for(let i=0;i<workers;i++){assert.deepEqual(await clients[i].write(states[i].payload),states[i].receipt);tally.replays++}}
  if(cycle%10===0){console.log(JSON.stringify(summary()));writeFileSync(join(root,'progress.json'),JSON.stringify(summary(),null,2))}
  await sleep(Math.max(0,2000-(performance.now()-b)));
 }
 await close(clients);clients=undefined;
 const py=`import sqlite3,json,sys\nc=sqlite3.connect(sys.argv[1]);o={ 'quick_check':c.execute('pragma quick_check').fetchall(), 'foreign_key_check':c.execute('pragma foreign_key_check').fetchall() };\nfor t in ['memory_nodes','memory_commits','memory_write_requests','memory_edges']:\n o[t]=c.execute('select count(*) from '+t).fetchone()[0]\no['current_nodes']=c.execute('select count(*) from memory_nodes where invalidated_at is null and valid_to is null').fetchone()[0]\nprint(json.dumps(o))`;
 const integrity=JSON.parse(execFileSync('python',['-c',py,db],{encoding:'utf8'}));assert.deepEqual(integrity.quick_check,[['ok']]);assert.deepEqual(integrity.foreign_key_check,[]);assert.equal(integrity.memory_nodes,tally.writes);assert.equal(integrity.memory_commits,tally.writes);assert.equal(integrity.memory_write_requests,tally.writes);assert.equal(integrity.current_nodes,workers);assert.equal(integrity.memory_edges,tally.corrections);
 const result={...summary(),integrity,success:true};console.log('FINAL',JSON.stringify(result));writeFileSync(join(root,'result.json'),JSON.stringify(result,null,2));
}catch(error){tally.failed++;console.error('FAILED',error.stack,JSON.stringify(summary()));writeFileSync(join(root,'failure.json'),JSON.stringify({error:String(error),stack:error.stack,...summary()},null,2));process.exitCode=1}finally{clearInterval(timer);if(clients)await Promise.allSettled(clients.map(c=>c.close()));for(const s of allChildren){if(s.child.exitCode===null&&s.child.signalCode===null)s.child.kill('SIGTERM');await s.closed;}}
