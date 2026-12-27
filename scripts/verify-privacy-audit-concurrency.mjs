import {MemoryService} from '../dist/storage/service.js';
import {inspectReceiptPrivacy} from '../dist/storage/maintenance.js';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';import assert from 'node:assert/strict';import {setTimeout as delay} from 'node:timers/promises';
// Synthetic disposable WAL fixture. The writer deliberately emulates the
// old fingerprint bug and the current scrub marker in one committed pair.
// The reader must see only complete pairs; no real project data is accessed.
let commit=null;
try { commit=execFileSync('git',['rev-parse','HEAD'],{cwd:fileURLToPath(new URL('../',import.meta.url)),encoding:'utf8'}).trim(); }catch {}
const root=mkdtempSync(join(tmpdir(),'cortex-concurrent-audit-')),file=join(root,'audit.db'),N=50;
const init=new MemoryService({dbPath:file});init.close();
const servicePath=new URL('../dist/storage/service.js',import.meta.url).href;
const erasePath=new URL('../dist/storage/erase.js',import.meta.url).href;
const writerCode=`import {MemoryService} from ${JSON.stringify(servicePath)};import {eraseFacts} from ${JSON.stringify(erasePath)};import {setTimeout as delay} from 'node:timers/promises';
const file=process.argv.at(-1);const s=new MemoryService({dbPath:file});
try {for(let i=0;i<${N};i++){
 s.store.db.transaction(()=>{
 const id='synthetic-id-'+i, k1='synthetic-old-'+i,k2='synthetic-new-'+i;
 s.upsert({id,content:'synthetic first '+i,request_id:k1});
 s.upsert({id,content:'synthetic second '+i,request_id:k2});
 const prior=s.store.db.prepare('SELECT fingerprint FROM memory_write_requests WHERE request_id=?').pluck().get(k1);
 eraseFacts(s.store.db,[{id}],{now:Date.now()});
 // Emulate a legacy digest on one already erased receipt, and a modern scrub
 // on another. Publish both together, so a consistent snapshot sees parity.
 s.store.db.prepare('UPDATE memory_write_requests SET fingerprint=? WHERE request_id=?').run(prior,k1);
 }).immediate();
 await delay(3);
}}finally{s.close()}`;
let done=false,exit,err='';const child=spawn(process.execPath,['--input-type=module','-e',writerCode,file],{stdio:['ignore','ignore','pipe']});
child.stderr.on('data',d=>err+=d);child.on('exit',(code,signal)=>{done=true;exit={code,signal}});
const samples=[],deadline=Date.now()+30_000;try{
 while(!done){
  assert.ok(Date.now()<deadline,'writer exceeded 30-second deadline');
  const r=inspectReceiptPrivacy(file);
  if(r.status==='unavailable'){
    assert.equal(r.legacyDigestReceipts,null);assert.equal(r.scrubbedReceipts,null);
  }else{
    assert.equal(r.legacyDigestReceipts,r.scrubbedReceipts);
    assert.equal(r.legacyAffectedIds,r.legacyDigestReceipts);
    assert.equal(r.unexpectedFingerprintReceipts,0);
    assert.equal(r.status,r.legacyDigestReceipts?'review_required':'no_legacy_digests_detected');
  }
  samples.push(r);
  await delay(1);
 }
 assert.equal(exit.code,0,err);
 const final=inspectReceiptPrivacy(file);assert.equal(final.legacyDigestReceipts,N);assert.equal(final.legacyAffectedIds,N);assert.equal(final.scrubbedReceipts,N);
 const complete=samples.filter(r=>r.status!=='unavailable');
 const snapshots=[...new Set(complete.map(r=>r.legacyDigestReceipts))];
 console.log(JSON.stringify({commit,writerTransactions:N,readSamples:samples.length,completeSamples:complete.length,unavailableSamples:samples.length-complete.length,distinctCommittedSnapshotCounts:snapshots,allCompleteSnapshotsConsistent:true,final,scope:'synthetic concurrent writer + read-only audit, compiled entry, not production throughput'},null,2));
}finally{if(!done){child.kill();await new Promise(resolve=>child.once('exit',resolve));}rmSync(root,{recursive:true,force:true});}
