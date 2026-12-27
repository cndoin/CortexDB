import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryService } from '../src/storage/service.js';
import { inspectStoredReplacementEvidence } from '../src/engine/replacement-evidence.js';
import { indexCorpus } from '../src/engine/tc-synppr.js';
import { makeNode } from '../src/engine/node.js';
import type { MemoryEdge } from '../src/engine/types.js';

const t0=Date.parse('2025-08-01T00:00:00Z'),DAY=86_400_000,NOW=t0+4*DAY;
function add(svc:MemoryService,id:string,content:string,day=0,opts:Partial<Parameters<MemoryService['upsert']>[0]>={}){
  svc.pinClock(t0+day*DAY);
  return svc.upsert({id,content,topic:'ops',session_id:'scope1',source:'USER_STATED',memory_type:'SEMANTIC',...opts}).node;
}
function noTargetPreview(report:ReturnType<MemoryService['replacementEvidence']>){
  assert.equal(report.targetPreviewProvided,false);assert.equal(report.recommendedTarget,null);assert.ok(!('reviewCandidates' in report));
}
function oldNew(svc:MemoryService){
  add(svc,'old','quartz cedar filing terminal');
  add(svc,'new','marble dispatch chamber',1,{replaces:['old']});
  svc.pinClock(NOW);
}
const query='quartz cedar filing terminal';

test('query-only discovers retired source but never a terminal; selected source exposes actual persisted path after reopen without ranking or ledger change',()=>{
  const dir=mkdtempSync(join(tmpdir(),'cortex-replacement-evidence-'));
  const path=join(dir,'fixture.db');let svc=new MemoryService({dbPath:path});
  try{
    add(svc,'old',query);add(svc,'mid','silver gallery register',1,{replaces:['old']});add(svc,'new','marble dispatch chamber',2,{replaces:['mid']});
    svc.close();svc=new MemoryService({dbPath:path});svc.pinClock(NOW);
    const before=svc.stats();const rankedBefore=svc.routeQuery(query,{now:NOW}).trace.ranked.map(r=>[r.node.id,r.score]);
    const discover=svc.replacementEvidence(query);
    assert.equal(discover.status,'SOURCE_SELECTION_REQUIRED');
    assert.deepEqual(discover.sourceObservations.map(s=>s.node.id),['old']);
    assert.ok(!JSON.stringify(discover).includes('marble dispatch chamber'));
    assert.deepEqual(discover.paths,[]);noTargetPreview(discover);
    const selected=svc.replacementEvidence(query,{sourceId:'old'});
    assert.equal(selected.status,'REVIEW_REQUIRED');assert.equal(selected.rankingChanged,false);
    assert.equal(selected.relationAuthenticated,false);assert.equal(selected.queryIntentEstablished,false);
    assert.equal(selected.usage,'INSPECTION_ONLY_NOT_ANSWER_OR_CONTEXT');
    assert.deepEqual(selected.paths.map(p=>p.nodeIds),[['old','mid','new']]);
    noTargetPreview(selected);assert.ok(!JSON.stringify(selected).includes('marble dispatch chamber'));
    const edges=svc.store.db.prepare("SELECT id,kind,from_id AS fromId,to_id AS toId FROM memory_edges WHERE kind='REPLACED_BY' ORDER BY id").all();
    assert.deepEqual(selected.paths[0].edges,edges);
    assert.deepEqual(svc.stats(),before);
    assert.deepEqual(svc.routeQuery(query,{now:NOW}).trace.ranked.map(r=>[r.node.id,r.score]),rankedBefore);
  }finally{svc.close();rmSync(dir,{recursive:true,force:true});}
});

test('live lexical competitor retains an unresolved link-only path, never a target preview',()=>{
  const svc=new MemoryService({dbPath:':memory:'});try{
    oldNew(svc);add(svc,'distractor','quartz cedar current newsletter',3);svc.pinClock(NOW);
    const before=svc.routeQuery(query,{now:NOW}).trace.ranked.map(r=>r.node.id);
    assert.ok(before.includes('distractor'));assert.ok(!before.includes('new'));
    const result=svc.replacementEvidence(query,{sourceId:'old'});
    assert.equal(result.status,'UNRESOLVED');assert.ok(result.reasons.includes('COMPETING_LIVE_MATCH'));
    assert.deepEqual(result.paths.map(p=>p.nodeIds),[['old','new']]);
    assert.deepEqual(result.competingLiveMatches.map(x=>x.id),['distractor']);noTargetPreview(result);
    assert.ok(!JSON.stringify(result).includes('marble dispatch chamber'));
    assert.deepEqual(svc.routeQuery(query,{now:NOW}).trace.ranked.map(r=>r.node.id),before);
  }finally{svc.close();}
});

test('branches, alternate old aliases and bad metadata remain ambiguous even after source selection',()=>{
  const svc=new MemoryService({dbPath:':memory:'});try{
    oldNew(svc);add(svc,'new-b','obsidian reception counter',2,{replaces:['old']});svc.pinClock(NOW);
    const branched=svc.replacementEvidence(query,{sourceId:'old'});
    assert.ok(branched.reasons.includes('AMBIGUOUS_TERMINALS'));
    assert.deepEqual(branched.paths.map(p=>p.nodeIds.at(-1)).sort(),['new','new-b']);
    noTargetPreview(branched);
    add(svc,'other-old',query+' second department',0,{topic:'other'});
    add(svc,'other-new','ruby records counter',2,{topic:'other',replaces:['other-old']});svc.pinClock(NOW);
    const competing=svc.replacementEvidence(query,{sourceId:'old'});
    assert.ok(competing.reasons.includes('MULTIPLE_MATCHED_SOURCES'));
    noTargetPreview(competing);
  }finally{svc.close();}
});

test('historical intent, future versions, extra attributes and negation cannot yield a review candidate',()=>{
  const svc=new MemoryService({dbPath:':memory:'});try{
    oldNew(svc);
    for(const opts of [{sourceId:'old',asOf:t0+1},{sourceId:'old',asOf:NOW+DAY}]){
      const result=svc.replacementEvidence(query,opts);assert.ok(result.reasons.includes('HISTORICAL_COORDINATE'));assert.deepEqual(result.paths,[]);
    }
    const historical=svc.replacementEvidence(query+' as of 2025-08-01',{sourceId:'old'});
    assert.ok(historical.reasons.includes('HISTORICAL_WORDING'));assert.deepEqual(historical.paths,[]);
    for(const q of [query+' price','exclude '+query,query+' author']){
      const result=svc.replacementEvidence(q,{sourceId:'old'});
      assert.equal(result.status,'UNRESOLVED');assert.ok(result.reasons.includes('EXCLUSION_OR_ATTRIBUTE_WORDING'));
      noTargetPreview(result);assert.ok(!JSON.stringify(result).includes('marble dispatch chamber'));
    }
    add(svc,'future-old','gold willow payroll console',0);
    add(svc,'future-new','next ledger service',2,{replaces:['future-old'],valid_from:new Date(t0+5*DAY).toISOString()});svc.pinClock(NOW);
    const scheduled=svc.replacementEvidence('gold willow payroll console',{sourceId:'future-old'});
    assert.ok(scheduled.reasons.includes('SOURCE_NOT_ELIGIBLE_OR_OUT_OF_SCOPE'));assert.deepEqual(scheduled.paths,[]);
    add(svc,'expired','coral willow observation terminal',0);add(svc,'scheduled','future telescope viewer',2,{valid_from:new Date(t0+5*DAY).toISOString()});svc.pinClock(t0+3*DAY);svc.bulkInvalidate([{id:'expired',at:new Date(t0+3*DAY).toISOString(),invalidate:false}]);svc.recordCausal('expired','scheduled','REPLACED_BY');svc.pinClock(NOW);
    const future=svc.replacementEvidence('coral willow observation terminal',{sourceId:'expired'});assert.ok(future.reasons.includes('FUTURE_OR_INVALID_VERSION'));assert.equal(future.paths[0].terminalState,'UNRESOLVED');noTargetPreview(future);
  }finally{svc.close();}
});

test('path scopes are exact and do not leak off-topic/off-session IDs or contents; unscoped cross-topic path remains evidence only',()=>{
  const svc=new MemoryService({dbPath:':memory:'});try{
    add(svc,'old',query);add(svc,'out-secret','SECRET CROSS-SCOPE CONTENT',1,{topic:'secret',session_id:'scope2',replaces:['old']});svc.pinClock(NOW);
    const scoped=svc.replacementEvidence(query,{sourceId:'old',topic:'ops',sessionId:'scope1'});
    assert.ok(scoped.reasons.includes('OUT_OF_SCOPE_OR_UNAVAILABLE_PATH'));assert.equal(scoped.status,'UNRESOLVED');
    noTargetPreview(scoped);assert.ok(!JSON.stringify(scoped).includes('out-secret'));assert.ok(!JSON.stringify(scoped).includes('SECRET CROSS-SCOPE CONTENT'));
    const notFound=svc.replacementEvidence(query,{sourceId:'out-secret',topic:'ops'});
    assert.ok(notFound.reasons.includes('SOURCE_NOT_ELIGIBLE_OR_OUT_OF_SCOPE'));assert.ok(!JSON.stringify(notFound).includes('out-secret'));
    const unscoped=svc.replacementEvidence(query,{sourceId:'old'});
    assert.ok(unscoped.reasons.includes('CROSS_TOPIC_PATH'));assert.ok(unscoped.reasons.includes('CROSS_SESSION_PATH'));
    assert.deepEqual(unscoped.paths[0].nodeIds,['old','out-secret']);noTargetPreview(unscoped);
    assert.ok(!JSON.stringify(unscoped).includes('SECRET CROSS-SCOPE CONTENT'));
  }finally{svc.close();}
});

test('guardrails are never review targets; AI-inferred links and unknown topic remain unresolved',()=>{
  const svc=new MemoryService({dbPath:':memory:'});try{
    add(svc,'old',query);add(svc,'inferred','marble dispatch chamber',1,{source:'AI_INFERRED',topic:'',replaces:['old']});svc.pinClock(NOW);
    const inferred=svc.replacementEvidence(query,{sourceId:'old'});
    assert.ok(inferred.reasons.includes('INFERRED_ENDPOINT'));assert.ok(inferred.reasons.includes('MISSING_TOPIC_METADATA'));noTargetPreview(inferred);
    add(svc,'rule','Never disclose the confidential backup.',2,{is_guardrail:true,memory_type:'CONSTRAINT'});svc.pinClock(NOW);svc.recordCausal('old','rule','REPLACED_BY');
    const withRule=svc.replacementEvidence(query,{sourceId:'old'});
    assert.ok(withRule.reasons.includes('RULE_PATH'));assert.ok(!JSON.stringify(withRule).includes('Never disclose'));
    assert.ok(!withRule.paths.some(p=>p.nodeIds.includes('rule')));noTargetPreview(withRule);
  }finally{svc.close();}
});

test('bounded cycles, long paths and oversized scanned data fail closed',()=>{
  const node=(id:string,content:string,retired=true)=>makeNode({id,content,source_authority:'USER_STATED',topic:'ops',valid_from:new Date(t0).toISOString(),recorded_at:new Date(t0).toISOString(),invalidated_at:retired?new Date(t0+DAY).toISOString():null});
  const edge=(id:number,from_id:string,to_id:string):MemoryEdge=>({id,from_id,to_id,kind:'REPLACED_BY',weight:2,coactivation_count:0});
  const cyclic=indexCorpus([node('old',query),node('mid','other old note')],[edge(1,'old','mid'),edge(2,'mid','old')]);
  const cycle=inspectStoredReplacementEvidence(cyclic,query,{sourceId:'old',now:NOW});
  assert.ok(cycle.reasons.includes('CYCLE_OR_INVALID_EDGE'));noTargetPreview(cycle);
  const nodes=[node('old',query),...Array.from({length:30},(_,i)=>node(`x${i}`,'unrelated '+i,i<29))];
  const edges=Array.from({length:30},(_,i)=>edge(i+1,i===0?'old':`x${i-1}`,`x${i}`));
  const deep=inspectStoredReplacementEvidence(indexCorpus(nodes,edges),query,{sourceId:'old',now:NOW});
  assert.ok(deep.reasons.includes('PATH_LIMIT'));assert.equal(deep.truncated,true);noTargetPreview(deep);
  const large=inspectStoredReplacementEvidence(indexCorpus([node('old',query),node('new','marble dispatch chamber',false),node('oversized','x'.repeat(20000),false)],[edge(1,'old','new')]),query,{sourceId:'old',now:NOW});
  assert.equal(large.truncated,true);assert.ok(large.reasons.includes('SCAN_LIMIT'));noTargetPreview(large);
});
