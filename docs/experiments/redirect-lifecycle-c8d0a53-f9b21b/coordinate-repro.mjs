import assert from 'node:assert/strict';
import {mkdirSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
const [repoArg,workArg]=process.argv.slice(2),repo=resolve(repoArg),work=resolve(workArg);
const {MemoryService}=await import(join(repo,'src/storage/service.ts'));
const {eraseFacts}=await import(join(repo,'src/storage/erase.ts'));
mkdirSync(work,{recursive:true});
const results={};
for(const scenario of ['erase-branch','rollback-time']){
 const path=join(work,scenario+'.db');assert.ok(!existsSync(path));
 const a=new MemoryService({dbPath:path}),b=new MemoryService({dbPath:path}),c=new MemoryService({dbPath:path});
 try{
  for(const [id,valid_from] of [['a','2026-01-01T00:00:00Z'],['b','2026-01-02T00:00:00Z'],['c','2026-01-03T00:00:00Z']])
    a.upsert({id,content:'synthetic '+id,valid_from});
  a.recordCausal('a','b','REPLACED_BY');
  const original=c.store.db.prepare("select * from memory_redirects where from_id='a'").get();
  if(scenario==='rollback-time')a.upsert({id:'b',content:'synthetic edited date',valid_from:'2026-02-01T00:00:00Z'});
  const latest=a.recordCausal('a','c','REPLACED_BY');
  const before=c.redirects.current('a');assert.equal(before,'c');
  if(scenario==='erase-branch')eraseFacts(b.store.db,[{id:'c'}],{now:Date.now()});
  else b.rollback(latest.commit.id);
  const after=c.redirects.current('a'),historical=c.redirects.current('a',Date.parse('2026-01-02T12:00:00Z'));
  const row=c.store.db.prepare("select * from memory_redirects where from_id='a'").get()??null;
  const graph=c.store.db.prepare("select from_id,to_id from memory_edges where kind='REPLACED_BY'").all();
  results[scenario]={before,after,historical,original,row,graph,verified:c.redirects.verify().ok,
    passed:after==='b'&&historical==='b'&&row?.effective_at===original.effective_at&&row?.recorded_at===original.recorded_at};
 }finally{for(const service of [a,b,c])service.close();}
}
console.log(JSON.stringify(results,null,2));
