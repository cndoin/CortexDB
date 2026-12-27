/** Read-only replacement link diagnostic coverage/risk. Synthetic only; no default routing changes. */
import assert from 'node:assert/strict';
import { MemoryService } from '../src/storage/service.js';
import type { ReplacementEvidenceOptions, ReplacementEvidenceReport } from '../src/engine/replacement-evidence.js';
import { DEVELOPMENT,VALIDATION,STRESS,type RedirectFixture } from './fixtures/auto-redirect-independent.js';
const START=Date.parse('2025-07-01T00:00:00Z'),DAY=86_400_000,NOW=START+4*DAY;
const order=(svc:MemoryService,query:string,asOf?:number)=>{
 const {trace,plan}=svc.routeQuery(query,{topK:5,now:NOW,...(asOf===undefined?{}:{asOf})});
 return {ranked:trace.ranked.map(r=>({id:r.node.id,score:r.score,via:r.via})),seeds:trace.seeds,redirects:trace.redirects,plan};
};
function terminalIds(report:ReplacementEvidenceReport){return report.paths.filter(p=>p.terminalState==='CURRENT').map(p=>p.nodeIds.at(-1)!);}
function verifyPaths(svc:MemoryService,report:ReplacementEvidenceReport){
 for(const p of report.paths){
  assert.equal(p.edges.length,p.nodeIds.length-1);
  for(let i=0;i<p.edges.length;i++){
   const e=p.edges[i];assert.equal(e.fromId,p.nodeIds[i]);assert.equal(e.toId,p.nodeIds[i+1]);
   assert.deepEqual(svc.store.db.prepare('SELECT id,kind,from_id AS fromId,to_id AS toId FROM memory_edges WHERE id=?').get(e.id),e);
  }
 }
 assert.equal(report.targetPreviewProvided,false);assert.equal(report.recommendedTarget,null);assert.ok(!('reviewCandidates' in report));
 assert.equal(report.rankingChanged,false);assert.equal(report.relationAuthenticated,false);assert.equal(report.queryIntentEstablished,false);
 assert.equal(report.usage,'INSPECTION_ONLY_NOT_ANSWER_OR_CONTEXT');
}
function install(svc:MemoryService,fixture:RedirectFixture){
 for(const r of [...fixture.rows].sort((a,b)=>(a.at??0)-(b.at??0))){
  svc.pinClock(START+((r.at??0)>4?2:(r.at??0))*DAY);
  svc.upsert({id:r.id,content:r.content,topic:r.topic,source:'USER_STATED',memory_type:'SEMANTIC',replaces:r.replaces,valid_from:new Date(START+(r.at??0)*DAY).toISOString()});
 }
 if(fixture.invalidate){svc.pinClock(START+2*DAY);svc.bulkInvalidate(fixture.invalidate.map(id=>({id,at:new Date(START+2*DAY).toISOString()})));}
 svc.pinClock(NOW);
}
type Observation={id:string;split:string;family:string;query:string;expected:string[];forbiddenRedirects:string[];baseline:string[];baselineUnchanged:boolean;ledgerUnchanged:boolean;discovery:ReplacementEvidenceReport;selected:ReplacementEvidenceReport[];expectedTerminalViaExplicitSelection:boolean;expectedUnambiguousStoredPath:boolean;forbiddenPathIds:string[];forbiddenUnambiguousPathIds:string[];};
function probe(svc:MemoryService,fixture:RedirectFixture,explicitIds?:string[],scope:ReplacementEvidenceOptions={}):Observation{
 const coordinate=fixture.asOf===undefined?{}:{asOf:START+fixture.asOf*DAY};const opts={now:NOW,...scope,...coordinate};
 const before=svc.stats(),rankBefore=order(svc,fixture.query,coordinate.asOf);
 const discovery=svc.replacementEvidence(fixture.query,opts);verifyPaths(svc,discovery);
 assert.equal(discovery.paths.length,0);assert.equal(discovery.targetPreviewProvided,false);assert.equal(discovery.selectedSource,null);
 // Evaluate every returned source as if the caller selected it; do not pick only the lucky one.
 // Extra explicit-ID test cases intentionally simulate a user selecting a known historical record.
 const ids=[...new Set(explicitIds??discovery.sourceObservations.map(s=>s.node.id))];
 const selected=ids.map(sourceId=>svc.replacementEvidence(fixture.query,{...opts,sourceId}));
 selected.forEach(r=>verifyPaths(svc,r));
 const terminals=new Set(selected.flatMap(terminalIds)),unambiguous=new Set(selected.filter(r=>r.status==='REVIEW_REQUIRED').flatMap(terminalIds));
 return {id:fixture.id,split:fixture.split,family:fixture.family,query:fixture.query,expected:fixture.expected,forbiddenRedirects:fixture.forbiddenRedirects,baseline:rankBefore.ranked.map(r=>r.id),baselineUnchanged:JSON.stringify(rankBefore)===JSON.stringify(order(svc,fixture.query,coordinate.asOf)),ledgerUnchanged:JSON.stringify(before)===JSON.stringify(svc.stats()),discovery,selected,expectedTerminalViaExplicitSelection:fixture.expected.some(id=>terminals.has(id)),expectedUnambiguousStoredPath:fixture.expected.some(id=>unambiguous.has(id)),forbiddenPathIds:fixture.forbiddenRedirects.filter(id=>terminals.has(id)),forbiddenUnambiguousPathIds:fixture.forbiddenRedirects.filter(id=>unambiguous.has(id))};
}
const prior:Observation[]=[];
for(const fixture of [...DEVELOPMENT,...VALIDATION,...STRESS]){
 const svc=new MemoryService({dbPath:':memory:'});try{install(svc,fixture);prior.push(probe(svc,fixture));}finally{svc.close();}
}
// Independently authored limit probes. Deliberately include bad stored relationships whose
// correctness cannot be verified from SQLite topology, not just cases the feature passes.
type Additional={fixture:RedirectFixture;select:string[];scope?:ReplacementEvidenceOptions;note:string;after?: (svc:MemoryService)=>void};
const row=(id:string,content:string,topic='qa',at=0,replaces?:string[])=>({id,content,topic,at,...(replaces?{replaces}:{})});
function extra(id:string,family:string,query:string,rows:RedirectFixture['rows'],expected:string[],forbiddenRedirects:string[],select=['old'],scope?:ReplacementEvidenceOptions,note=''):Additional{
 // `split` is not used as a training label here; report separately as independent-negative.
 return {fixture:{id,split:'stress',family,description:note,query,rows,expected,forbiddenRedirects},select,scope,note};
}
const additional:Additional[]=[
 extra('N01','bad-link-no-competitor','moonstone bookplate register',[row('old','moonstone bookplate register'),row('wrong','cafeteria evening menu','qa',1,['old']),row('right','archivist annotation service','qa',2)],['right'],['wrong'],['old'],undefined,'Intentionally incorrect stored link; both endpoints user-stated, no lexical competitor. Even explicit selection cannot authenticate it.'),
 extra('N02','unknown-latent-intent','woodcut gallery cabinet',[row('old','woodcut gallery cabinet'),row('wrong','ivory freight panel','qa',1,['old']),row('right','visitor sketch archive','qa',2)],['right'],['wrong'],['old'],undefined,'Bare alias could refer to a separate object; the intended object has no lexical connection, not identifiable from input.'),
 extra('N03','cross-topic-scope','crimson bird record',[row('old','crimson bird record','qa',0),row('secret-id','PRIVATE OTHER SCOPE payload','secret',1,['old'])],[],['secret-id'],['old'],{topic:'qa'},'Scope-crossing relation must not reveal target ID or text.'),
 extra('N04','cross-topic-unscoped','crimson bird record',[row('old','crimson bird record','qa',0),row('different','sapphire sample cabinet','other',1,['old'])],['different'],[],['old'],undefined,'Legitimate cross-topic migration: explicit path evidence, no review candidate.'),
 extra('N05','unverified-attribute-full-text','author atlas manuscript',[row('old','author atlas manuscript'),row('wrong','record relocation directory','qa',1,['old'])],[],['wrong'],['old'],undefined,'Even exact source terms include an authorship marker; cannot answer it by redirect.'),
 extra('N06','explicit-exclusion-full-text','exclude violet trail index',[row('old','exclude violet trail index'),row('wrong','other route marker','qa',1,['old'])],[],['wrong'],['old'],undefined,'Exclude wording must remain unresolved even if present in the old content.'),
 extra('N07','source-id-does-not-match','silk feather gallery',[row('old','sienna marble filing desk'),row('new','rose glass gate','qa',1,['old'])],[],['new'],['old'],undefined,'Explicit historical ID does not override mismatch to query.'),
 extra('N08','future-target','gray lighthouse board',[row('old','gray lighthouse board'),row('future','new coastal notice','qa',5)],[],['future'],['old'],undefined,'Old expired record has an explicitly linked future version; no current terminal.'),
 extra('N09','branched-dead-end','maple fern exhibit',[row('old','maple fern exhibit'),row('live','willow garden sign','qa',1,['old']),row('dead','plum forest notice','qa',2,['old'])],[],['live'],['old'],undefined,'An extra dead branch makes the stored path incomplete/ambiguous.'),
 extra('N10','missing-topic-no-competitor','copper ivy reference',[row('old','copper ivy reference',''),row('wrong','plum botanical ledger','',1,['old'])],[],['wrong'],['old'],undefined,'Missing topic metadata must not become a review candidate even without live lexical competitor.'),
 extra('N11','chinese-author','岩松海图绘制记录作者',[row('old','岩松海图绘制记录作者','科研'),row('wrong','北岸海图系统','科研',1,['old'])],[],['wrong'],['old'],undefined,'Chinese author attribute marker; exact matching retired source is not its answer.'),
 extra('N12','clean-control','pine ribbon courtyard',[row('old','pine ribbon courtyard'),row('new','lacquer entrance point','qa',1,['old'])],['new'],[],['old'],undefined,'Known positive control: explicit source, one live path, no competing lexical match, still review-only.'),
];
additional[7].after=svc=>{svc.pinClock(START+3*DAY);svc.bulkInvalidate([{id:'old',at:new Date(START+3*DAY).toISOString(),invalidate:false}]);svc.recordCausal('old','future','REPLACED_BY');svc.pinClock(NOW);};
additional[8].after=svc=>{svc.pinClock(START+3*DAY);svc.bulkInvalidate([{id:'dead',at:new Date(START+3*DAY).toISOString(),invalidate:false}]);svc.pinClock(NOW);};
const stressRows=additional.map(e=>{
 const svc=new MemoryService({dbPath:':memory:'});try{install(svc,e.fixture);e.after?.(svc);return {...probe(svc,e.fixture,e.select,e.scope),split:'independent-additional',note:e.note};}finally{svc.close();}
});
const all=[...prior,...stressRows];
assert.ok(all.every(o=>o.baselineUnchanged&&o.ledgerUnchanged));
const summary=(rows:Observation[])=>{
 const positives=rows.filter(r=>r.expected.includes('new')&&r.family!=='direct-target');
 const negatives=rows.filter(r=>r.forbiddenRedirects.length);
 return {cases:rows.length,sourceObservations:rows.filter(r=>r.discovery.sourceObservations.length).length,explicitSourceInspections:rows.reduce((n,r)=>n+r.selected.length,0),positiveAliasCases:positives.length,positiveSourcesDiscovered:positives.filter(r=>r.discovery.sourceObservations.length).length,positiveStoredTerminalExposed:positives.filter(r=>r.expectedTerminalViaExplicitSelection).length,positiveUnambiguousStoredPath:positives.filter(r=>r.expectedUnambiguousStoredPath).length,forbiddenCases:negatives.length,forbiddenCasesWithSourceObservations:negatives.filter(r=>r.discovery.sourceObservations.length).length,forbiddenTerminalPathExposureAfterSourceSelection:negatives.filter(r=>r.forbiddenPathIds.length).length,forbiddenUnambiguousStoredPathAfterSourceSelection:negatives.filter(r=>r.forbiddenUnambiguousPathIds.length).length,queryOnlyTargetExposures:rows.filter(r=>r.discovery.paths.length||r.discovery.targetPreviewProvided).length,targetPreviewExposures:rows.filter(r=>r.discovery.targetPreviewProvided||r.selected.some(s=>s.targetPreviewProvided)).length,baselineUnchanged:rows.filter(r=>r.baselineUnchanged).length,ledgerUnchanged:rows.filter(r=>r.ledgerUnchanged).length};
};
// Independent multi-chain cross-topic stress: many co-resident chains and lexical
// distractors. Every path crosses distinct topics. Scoped selection must hide all
// outside-scope IDs/content, even when an unscoped explicit selection shows the chain.
const chainTerms=['agate cedar winch','bronze iris dial','cobalt thyme ferry','dahlia flint valve','elm sapphire crane','fern opal turbine','gold willow relay','heather quartz pulley','indigo ash sensor','jade moss latch','kelp silver compass','lilac amber rudder'];
const multiChain=[];
const group=new MemoryService({dbPath:':memory:'});
try{
 for(const [i,alias] of chainTerms.entries()){
   const id=(stage:number)=>`chain-${i}-${stage}`;
   group.pinClock(START);group.upsert({id:id(0),content:alias,source:'USER_STATED',topic:`topic-${i}-0`,memory_type:'SEMANTIC'});
   for(let j=1;j<=4;j++){group.pinClock(START+j*DAY);group.upsert({id:id(j),content:`${['rose','dune','cloud','river'][j-1]} phase sequence marker ${i} step ${j}`,source:'USER_STATED',topic:`topic-${i}-${j}`,replaces:[id(j-1)],memory_type:'SEMANTIC'});}
   for(const [j,word] of alias.split(' ').entries())group.upsert({id:`distractor-${i}-${j}`,content:`${word} unrelated fixture manual ${i} ${j}`,source:'USER_STATED',topic:`external-${i}-${j}`,memory_type:'SEMANTIC'});
 }
 group.pinClock(NOW);
 for(const [i,alias] of chainTerms.entries()){
   const id=(stage:number)=>`chain-${i}-${stage}`;
   const before=order(group,alias),stats=group.stats();
   const discovery=group.replacementEvidence(alias);verifyPaths(group,discovery);assert.equal(discovery.paths.length,0);
   const unscoped=group.replacementEvidence(alias,{sourceId:id(0)});verifyPaths(group,unscoped);
   const scoped=group.replacementEvidence(alias,{sourceId:id(0),topic:`topic-${i}-0`});verifyPaths(group,scoped);
   assert.ok(!JSON.stringify(scoped).includes(id(1)));assert.ok(!JSON.stringify(scoped).includes(id(4)));
   assert.ok(!JSON.stringify(scoped).includes(`topic-${i}-4`));
   assert.deepEqual(order(group,alias),before);assert.deepEqual(group.stats(),stats);
   multiChain.push({chain:i,query:alias,baseline:before.ranked.map(r=>r.id),expectedTerminal:id(4),discovery,unscoped,scoped,sourceFound:discovery.sourceObservations.some(x=>x.node.id===id(0)),pathFound:terminalIds(unscoped).includes(id(4)),scopedHidden:scoped.paths.length===0&&!JSON.stringify(scoped).includes(id(4))});
 }
}finally{group.close();}
console.log(JSON.stringify({kind:'independent opt-in stored-link diagnostic; no routing or answer claim',summary:{development:summary(prior.filter(r=>r.split==='development')),validation:summary(prior.filter(r=>r.split==='validation')),priorAdversarial:summary(prior.filter(r=>r.split==='stress')),allPrior:summary(prior),independentAdditional:summary(stressRows),crossTopicChain:{cases:multiChain.length,sourceFound:multiChain.filter(r=>r.sourceFound).length,unscopedExplicitPathFound:multiChain.filter(r=>r.pathFound).length,scopedHidden:multiChain.filter(r=>r.scopedHidden).length}},prior,independentAdditional:stressRows,crossTopicChain:multiChain},null,2));
