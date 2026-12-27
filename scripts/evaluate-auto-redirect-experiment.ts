/** Experimental comparison only. No production routing code is changed. */
import { MemoryService } from '../src/storage/service.js';
import { retrieve } from '../src/engine/tc-synppr.js';
import { tokenize } from '../src/engine/text.js';
import { isCurrentlyTrue } from '../src/engine/temporal.js';
import { configForPlan, type RoutePlan } from '../src/engine/router.js';
import type { RetrievalTrace } from '../src/engine/types.js';
import { DEVELOPMENT, VALIDATION, STRESS, type RedirectFixture } from './fixtures/auto-redirect-independent.js';

const START=Date.parse('2025-07-01T00:00:00Z'), DAY=86_400_000, NOW=START+4*DAY, TOP_K=5;
// Pre-specified experiment gates; no tuning on validation (or development).
const MIN_COVERAGE=0.8, MIN_MATCHED_TERMS=2;
const MAX_GRAPH_ROWS=20_000;
const queryTerms=(q:string)=>new Set(tokenize(q));
const matched=(terms:Set<string>,text:string)=>{const words=new Set(tokenize(text));return [...terms].filter(word=>words.has(word)).length;};
const facts=(trace:RetrievalTrace)=>trace.ranked.filter(x=>!x.node.is_guardrail).slice(0,TOP_K).map(x=>x.node.id);
const orderedSeeds=(trace:RetrievalTrace)=>[...trace.seeds].sort((a,b)=>b.seedScore-a.seedScore||a.id.localeCompare(b.id));
const outcome=(ids:string[],fixture:RedirectFixture)=>({ids,expectedHit:fixture.expected.length?fixture.expected.every(id=>ids.includes(id)):null,expectedTop1:fixture.expected.length?fixture.expected.includes(ids[0]??''):null,falseRedirect:fixture.forbiddenRedirects.filter(id=>ids.includes(id)),falseTop1:fixture.forbiddenRedirects.includes(ids[0]??'')});

/** All live terminal nodes reachable via explicitly stored replacement edges, bounded by graph size.
 * A live node ends traversal (a scheduled future successor must not hide the current fact).
 * This rejects ambiguous branching rather than adopting the production map's preferred successor.
 */
function liveTerminals(service:MemoryService,id:string):string[]{
 const corpus=service.indexed, seen=new Set<string>(), hits=new Set<string>(), pending=[id];
 for(let i=0;i<pending.length&&seen.size<=MAX_GRAPH_ROWS;i++){
  const current=pending[i];if(seen.has(current))continue;seen.add(current);
  const node=corpus.nodes.get(current);if(!node)continue;
  if(current!==id&&isCurrentlyTrue(node,NOW)){if(!node.is_guardrail)hits.add(current);continue;}
  if(Date.parse(node.valid_from)>NOW)continue;
  for(const edge of corpus.outEdges.get(current)??[])if(edge.kind==='REPLACED_BY'&&!seen.has(edge.to_id))pending.push(edge.to_id);
 }
 if(seen.size>MAX_GRAPH_ROWS)return [];
 return [...hits].sort();
}

type ExperimentalDecision={mode:'liberal'|'conservative';reason:string;source?:string;proposed?:string;attempted:boolean;returned:boolean;ids:string[];features?:{queryTerms:number;oldMatched:number;bestLiveMatched:number;sourceTopic:string;terminalTopic:string;liveTerminals:string[];strongestSeed:boolean}};
function evaluatePolicy(service:MemoryService,fixture:RedirectFixture,trace:RetrievalTrace,plan:RoutePlan,mode:ExperimentalDecision['mode']):ExperimentalDecision {
 const baseline=facts(trace);
 const skip=(reason:string, extra:Partial<ExperimentalDecision>={}):ExperimentalDecision=>({mode,reason,attempted:false,returned:false,ids:baseline,...extra});
 if(fixture.asOf!==undefined)return skip('explicit historical coordinate: do not change');
 if(plan.paths.some(p=>p.path==='graph'))return skip('existing graph route: do not change');
 const corpus=service.indexed, terms=queryTerms(fixture.query), seeds=orderedSeeds(trace);
 const redirects=seeds.flatMap(seed=>{
  const source=corpus.nodes.get(seed.id);
  const edge=trace.redirects.find(r=>r.from===seed.id&&r.energy>0);
  const destination=edge&&corpus.nodes.get(edge.to);
  if(!source||!destination||!edge||source.is_guardrail||destination.is_guardrail||isCurrentlyTrue(source,NOW)||!isCurrentlyTrue(destination,NOW)||matched(terms,source.content)===0)return [];
  return [{seed,source,destination,edge}];
 });
 const chosen=redirects[0];if(!chosen)return skip('no positively reached live replacement from a retired lexical seed');
 const {source,destination,seed}=chosen;
 const oldMatched=matched(terms,source.content);
 const bestLiveMatched=Math.max(0,...[...corpus.nodes.values()].filter(n=>!n.is_guardrail&&isCurrentlyTrue(n,NOW)).map(n=>matched(terms,n.content)));
 const sourceTerminals=liveTerminals(service,source.id);
 const fields={source:source.id,proposed:destination.id,features:{queryTerms:terms.size,oldMatched,bestLiveMatched,sourceTopic:source.topic,terminalTopic:destination.topic,liveTerminals:sourceTerminals,strongestSeed:seeds[0]?.id===seed.id}};
 if(baseline.includes(destination.id))return skip('replacement already in baseline top-k',fields);
 if(mode==='conservative'){
  if(seeds[0]?.id!==seed.id)return skip('retired source is not the strongest seed',fields);
  if(terms.size<MIN_MATCHED_TERMS||oldMatched<MIN_MATCHED_TERMS||oldMatched/terms.size<MIN_COVERAGE)return skip('insufficient old lexical coverage',fields);
  if(bestLiveMatched>=oldMatched)return skip('live fact matches as many query terms as retired source',fields);
  if(/\b(?:not|never|except|without|instead|versus)\b/i.test(fixture.query)||/不要|不是|除外|而非/u.test(fixture.query))return skip('explicit exclusion or comparison wording',fields);
  if(sourceTerminals.length!==1||sourceTerminals[0]!==destination.id)return skip('replacement branches or terminal are ambiguous',fields);
  if(source.topic&&destination.topic&&source.topic!==destination.topic)return skip('source and terminal carry different topic metadata',fields);
  // Another matched retired seed with equal coverage toward a different live destination is ambiguous.
  if(redirects.some(r=>r.source.id!==source.id&&r.destination.id!==destination.id&&matched(terms,r.source.content)>=oldMatched))return skip('competing retired alias has equal or stronger coverage',fields);
 }
 const nodesNeeded=trace.seeds.length+1;
 if(nodesNeeded>MAX_GRAPH_ROWS)return skip('bounded graph size cap',fields);
 // The actual engine is rerun using the same route configuration and one additional verified target,
 // rather than artificially prepending an expected ID or changing retrieval scores.
 const cfg=configForPlan(plan,{...service.config,now:NOW,topK:TOP_K});
 const rerun=retrieve(corpus,fixture.query,{config:{...cfg,local:{maxHops:0,maxNodes:nodesNeeded,include:[destination.id]}}});
 const ids=facts(rerun);
 if(!ids.includes(destination.id))return {mode,reason:'bounded rerun did not retrieve the proposed target; leave baseline unchanged',attempted:true,returned:false,ids:baseline,...fields};
 return {mode,reason:'bounded graph included verified live replacement',attempted:true,returned:true,ids,...fields};
}

type Row={id:string;split:RedirectFixture['split'];family:string;description:string;query:string;expected:string[];forbiddenRedirects:string[];baseline:ReturnType<typeof outcome>;liberal:ReturnType<typeof outcome>&{decision:ExperimentalDecision};conservative:ReturnType<typeof outcome>&{decision:ExperimentalDecision};planPaths:string[];seedIds:string[];positiveRedirectIntent:boolean;};
const observations:Row[]=[];
const predefinedOnly=process.argv.includes('--predefined-only');
const fixtures=predefinedOnly?[...DEVELOPMENT,...VALIDATION]:[...DEVELOPMENT,...VALIDATION,...STRESS];
for(const fixture of fixtures){
 const service=new MemoryService({dbPath:':memory:'});
 try{
  for(const r of [...fixture.rows].sort((a,b)=>(a.at??0)-(b.at??0))){
   service.pinClock(START+(r.at??0)*DAY);
   // Scheduled future rows are recorded today with a later effective start.
   const scheduled=(r.at??0)>4;
   if(scheduled)service.pinClock(START+2*DAY);
   service.upsert({id:r.id,content:r.content,topic:r.topic,source:'USER_STATED',memory_type:'SEMANTIC',replaces:r.replaces,valid_from:new Date(START+(r.at??0)*DAY).toISOString()});
  }
  if(fixture.invalidate){service.pinClock(START+2*DAY);service.bulkInvalidate(fixture.invalidate.map(id=>({id,at:new Date(START+2*DAY).toISOString()})));}
  service.pinClock(NOW);
  const {trace,plan}=service.routeQuery(fixture.query,{topK:TOP_K,now:NOW,...(fixture.asOf!==undefined?{asOf:START+fixture.asOf*DAY}:{})});
  const baseline=outcome(facts(trace),fixture);
  const liberal=evaluatePolicy(service,fixture,trace,plan,'liberal');
  const conservative=evaluatePolicy(service,fixture,trace,plan,'conservative');
  observations.push({id:fixture.id,split:fixture.split,family:fixture.family,description:fixture.description,query:fixture.query,expected:fixture.expected,forbiddenRedirects:fixture.forbiddenRedirects,baseline,liberal:{...outcome(liberal.ids,fixture),decision:liberal},conservative:{...outcome(conservative.ids,fixture),decision:conservative},planPaths:plan.paths.map(x=>x.path),seedIds:orderedSeeds(trace).map(x=>x.id),positiveRedirectIntent:fixture.expected.includes('new')});
 }finally{service.close();}
}
function summarize(rows:Row[],policy:'baseline'|'liberal'|'conservative'){
 const positives=rows.filter(r=>r.positiveRedirectIntent);
 const required=rows.filter(r=>r.expected.length>0);
 const forbidden=rows.filter(r=>r.forbiddenRedirects.length>0);
 return {cases:rows.length,positiveRedirectCases:positives.length,redirectHitAt5:positives.filter(r=>r[policy].expectedHit).length,redirectHitAt1:positives.filter(r=>r[policy].expectedTop1).length,requiredCases:required.length,requiredHitAt5:required.filter(r=>r[policy].expectedHit).length,requiredHitAt1:required.filter(r=>r[policy].expectedTop1).length,forbiddenRedirectCases:forbidden.length,falseRedirectAt5:forbidden.filter(r=>r[policy].falseRedirect.length).length,falseRedirectAt1:forbidden.filter(r=>r[policy].falseTop1).length,newFalseRedirectAt5:forbidden.filter(r=>r[policy].falseRedirect.some(id=>!r.baseline.falseRedirect.includes(id))).length,rescuedRequired:required.filter(r=>!r.baseline.expectedHit&&r[policy].expectedHit).length,lostRequired:required.filter(r=>r.baseline.expectedHit&&!r[policy].expectedHit).length,changedTop1:rows.filter(r=>r[policy].ids[0]!==r.baseline.ids[0]).length,attempts:policy==='baseline'?null:rows.filter(r=>r[policy].decision.attempted).length,accepted:policy==='baseline'?null:rows.filter(r=>r[policy].decision.returned).length};
}
const summaries=Object.fromEntries((predefinedOnly?['development','validation']:['development','validation','stress']).map(split=>[split,Object.fromEntries((['baseline','liberal','conservative'] as const).map(policy=>[policy,summarize(observations.filter(r=>r.split===split),policy)]))]));
console.log(JSON.stringify({kind:'independent synthetic current-auto redirect experiment; production router unchanged',clock:new Date(NOW).toISOString(),topK:TOP_K,preSpecifiedGates:{minCoverage:MIN_COVERAGE,minMatchedTerms:MIN_MATCHED_TERMS,maxGraphRows:MAX_GRAPH_ROWS,strictUniqueLiveTerminal:true,strictBestLiveCoverage:true,strictTopicAgreement:true,strictExclusionWording:true},summaries,observations},null,2));
