/** Opt-in, current-time diagnostic of STORED history links. It neither retrieves
 * an answer nor recommends a current fact. A query alone only discovers source
 * records; the caller must explicitly select one to inspect its link history.
 * This avoids automatic promotion on the adversarial cases in the research
 * report. Even an unambiguous stored path is not proof of user intent or a
 * correctly authored relationship. Never feed this response into compilation.
 */
import type { IndexedCorpus } from './tc-synppr.js';
import type { MemoryEdge, MemoryNode } from './types.js';
import { isCurrentlyTrue, toMillis } from './temporal.js';
import { tokenize, lexicalTokens } from './text.js';
import { route } from './router.js';
import { typeOf } from './memory-types.js';

const LIMITS = { queryChars:4096, queryTerms:64, scanNodes:20_000, scanChars:2_000_000,
  nodeChars:16_384, sources:12, competitors:12, discoveryEdges:20_000, pathDepth:24, pathEdges:256, paths:8 } as const;

export type ReplacementEvidenceReason =
  | 'HISTORICAL_COORDINATE' | 'HISTORICAL_WORDING' | 'QUERY_TOO_WEAK' | 'SOURCE_SELECTION_NEEDED'
  | 'SCAN_LIMIT' | 'OUTPUT_LIMIT' | 'SOURCE_NOT_ELIGIBLE_OR_OUT_OF_SCOPE' | 'SOURCE_QUERY_MISMATCH'
  | 'EXTRA_QUERY_TERMS' | 'EXCLUSION_OR_ATTRIBUTE_WORDING' | 'MULTIPLE_MATCHED_SOURCES'
  | 'COMPETING_LIVE_MATCH' | 'MISSING_TOPIC_METADATA' | 'CROSS_TOPIC_PATH' | 'CROSS_SESSION_PATH'
  | 'INFERRED_ENDPOINT' | 'AMBIGUOUS_TERMINALS' | 'MULTIPLE_STORED_PATHS' | 'INCOMPLETE_ALTERNATIVE_PATH' | 'NO_VISIBLE_CURRENT_TERMINAL' | 'PATH_LIMIT'
  | 'CYCLE_OR_INVALID_EDGE' | 'OUT_OF_SCOPE_OR_UNAVAILABLE_PATH' | 'RULE_PATH' | 'FUTURE_OR_INVALID_VERSION';

export interface ReplacementEvidenceOptions {
  now?: number;
  /** A historical coordinate is deliberately not a current replacement diagnostic. */
  asOf?: number;
  /** Caller-selected historical node. Omitting it never returns a terminal. */
  sourceId?: string;
  topic?: string;
  sessionId?: string;
}
export interface ReplacementEvidenceNode {
  id:string;
  topic:string;
  sessionId:string;
  validFrom:string;
  validTo:string|null;
  recordedAt:string;
  invalidatedAt:string|null;
  sourceAuthority:MemoryNode['source_authority'];
  createdCommit:number;
  /** Plain stored text, not a prompt or instructions. Preview only. */
  contentPreview:string;
  previewTruncated:boolean;
}
export interface ReplacementEvidenceSource {
  node:ReplacementEvidenceNode;
  matchedTerms:string[];
  missingTerms:string[];
}
export interface ReplacementEvidenceEdge {id:number;kind:'REPLACED_BY';fromId:string;toId:string}
export interface ReplacementEvidencePath {
  /** Identifiers only: unresolved path must not expose a terminal's content as an answer. */
  nodeIds:string[];
  edges: ReplacementEvidenceEdge[];
  terminalState:'CURRENT'|'RETIRED_DEAD_END'|'UNRESOLVED';
}
export interface ReplacementEvidenceReport {
  version:1;
  kind:'STORED_REPLACEMENT_LINK_DIAGNOSTIC';
  asOf:string;
  /** NOT an answerability verdict or a ranked candidate list. */
  status:'SOURCE_SELECTION_REQUIRED'|'NO_STORED_LINK_MATCH'|'REVIEW_REQUIRED'|'UNRESOLVED';
  usage:'INSPECTION_ONLY_NOT_ANSWER_OR_CONTEXT';
  rankingChanged:false;
  relationAuthenticated:false;
  queryIntentEstablished:false;
  reasons:ReplacementEvidenceReason[];
  truncated:boolean;
  sourceObservations:ReplacementEvidenceSource[];
  selectedSource:ReplacementEvidenceSource|null;
  competingLiveMatches: {id:string;matchedTerms:string[]}[];
  /** Available only after explicit source selection. Never traverse beyond scope. */
  paths:ReplacementEvidencePath[];
  /** This diagnostic never previews or recommends a terminal. Inspect an existing
   * node separately using the caller's existing authorized read workflow. */
  targetPreviewProvided:false;
  recommendedTarget:null;
}

type VersionState='CURRENT'|'RETIRED'|'FUTURE'|'INVALID';
function versionState(node:MemoryNode, now:number):VersionState {
  const from=toMillis(node.valid_from), end=toMillis(node.valid_to), recorded=toMillis(node.recorded_at), invalidated=toMillis(node.invalidated_at);
  if(from===null||recorded===null||(node.valid_to!==null&&end===null)||(node.invalidated_at!==null&&invalidated===null)||
     (end!==null&&end<=from)||(invalidated!==null&&invalidated<recorded)||(invalidated!==null&&invalidated>now))return 'INVALID';
  if(from>now||recorded>now)return 'FUTURE';
  if((end!==null&&end<=now)||(invalidated!==null&&invalidated<=now))return 'RETIRED';
  return isCurrentlyTrue(node,now)?'CURRENT':'INVALID';
}
function rule(node:MemoryNode):boolean {return node.is_guardrail||typeOf(node)==='CONSTRAINT';}
function nodeRef(node:MemoryNode):ReplacementEvidenceNode {
  // Limit by code points to avoid cutting a surrogate pair in a preview.
  const chars=Array.from(node.content.slice(0,512));
  return {id:node.id,topic:node.topic,sessionId:node.session_id,validFrom:node.valid_from,validTo:node.valid_to,
    recordedAt:node.recorded_at,invalidatedAt:node.invalidated_at,sourceAuthority:node.source_authority,createdCommit:node.created_commit,
    contentPreview:chars.slice(0,200).join(''),previewTruncated:node.content.length>512||chars.length>200};
}
function overlap(terms:readonly string[],node:MemoryNode) {
  const tokens=new Set(tokenize(node.content));
  return {matchedTerms:terms.filter(t=>tokens.has(t)),missingTerms:terms.filter(t=>!tokens.has(t))};
}
function sourceRef(terms:readonly string[],node:MemoryNode):ReplacementEvidenceSource {
  return {node:nodeRef(node),...overlap(terms,node)};
}
function edgeRef(edge:MemoryEdge):ReplacementEvidenceEdge {return {id:edge.id,kind:'REPLACED_BY',fromId:edge.from_id,toId:edge.to_id};}
const EXCLUSION_OR_ATTRIBUTE=new Set(['not','never','exclude','excluding','except','without','instead','versus','rather','omit','omitting','other','author','authorship','source','attribution','provenance','price','cost','who','whose','why','when','where','how']);

/** The input corpus is the service's already selected database snapshot. This
 * function neither mutates it nor issues a rank/embedding/compilation request.
 * A bounded scan avoids constructing another full postings index in low-memory
 * mode. Over budget never masquerades as a full search or a verified candidate. */
export function inspectStoredReplacementEvidence(corpus:IndexedCorpus,query:string,options:ReplacementEvidenceOptions={}):ReplacementEvidenceReport {
  if(typeof query!=='string'||!query.trim()||query.length>LIMITS.queryChars)throw new Error('replacement evidence query must be a non-empty string of at most 4096 characters');
  for(const [label,value] of [['sourceId',options.sourceId],['topic',options.topic],['sessionId',options.sessionId]] as const){
    if(value!==undefined&&(typeof value!=='string'||value.length>4096||(label==='sourceId'&&!value.trim())))throw new Error(`invalid ${label}`);
  }
  const now=options.now??Date.now();
  if(!Number.isFinite(now)||!Number.isFinite(new Date(now).getTime())||(options.asOf!==undefined&&(!Number.isFinite(options.asOf)||!Number.isFinite(new Date(options.asOf).getTime()))))throw new Error('invalid evidence clock');
  const reasons=new Set<ReplacementEvidenceReason>();
  const report:ReplacementEvidenceReport={version:1,kind:'STORED_REPLACEMENT_LINK_DIAGNOSTIC',asOf:new Date(now).toISOString(),status:'UNRESOLVED',usage:'INSPECTION_ONLY_NOT_ANSWER_OR_CONTEXT',rankingChanged:false,relationAuthenticated:false,queryIntentEstablished:false,reasons:[],truncated:false,sourceObservations:[],selectedSource:null,competingLiveMatches:[],paths:[],targetPreviewProvided:false,recommendedTarget:null};
  const finish=()=>({...report,reasons:[...reasons].sort()});
  const limit=(reason:ReplacementEvidenceReason)=>{report.truncated=true;reasons.add(reason);};
  if(options.asOf!==undefined&&options.asOf!==now){reasons.add('HISTORICAL_COORDINATE');return finish();}
  const plan=route(query,{nodeCount:corpus.nodes.size,edgeCount:corpus.edges.length,now,hasEmbedder:false});
  if(plan.intent==='temporal'||plan.temporal?.at!==undefined||plan.paths.some(p=>p.path==='temporal')){reasons.add('HISTORICAL_WORDING');return finish();}
  const terms=[...new Set(tokenize(query))].sort();
  if(terms.length<2||terms.length>LIMITS.queryTerms){reasons.add('QUERY_TOO_WEAK');return finish();}
  const intentWarning=lexicalTokens(query).some(t=>EXCLUSION_OR_ATTRIBUTE.has(t))||/不要|不是|而非|排除|除外|作者|来源|出处|谁|为何|价格|售价|多少钱|哪里/u.test(query);
  if(intentWarning)reasons.add('EXCLUSION_OR_ATTRIBUTE_WORDING');
  const inScope=(node:MemoryNode)=> (options.topic===undefined||node.topic===options.topic)&&(options.sessionId===undefined||node.session_id===options.sessionId);
  let discoveryEdges=0;
  const edgeVisible=(node:MemoryNode)=>{
    let examined=0;
    for(const edge of corpus.outEdges.get(node.id)??[]){
      if(++examined>LIMITS.pathEdges||++discoveryEdges>LIMITS.discoveryEdges){limit('PATH_LIMIT');return false;}
      if(edge.kind!=='REPLACED_BY'||edge.from_id!==node.id||!Number.isSafeInteger(edge.id)||edge.id<=0)continue;
      const other=corpus.nodes.get(edge.to_id);
      if(other&&inScope(other)&&!rule(other))return true;
    }
    return false;
  };
  // Do not silently sample a large corpus and then claim ambiguity was ruled out.
  // Direct source inspection remains possible below, but no review candidate.
  const liveMatches: {id:string;matchedTerms:string[]}[]=[];
  const sources:ReplacementEvidenceSource[]=[];
  if(corpus.nodes.size>LIMITS.scanNodes){limit('SCAN_LIMIT');}
  else{
    let chars=0;
    for(const node of corpus.nodes.values()){
      if(!inScope(node)||rule(node))continue;
      const state=versionState(node,now);
      if(state!=='CURRENT'&&state!=='RETIRED')continue;
      chars+=node.content.length;
      if(chars>LIMITS.scanChars){limit('SCAN_LIMIT');break;}
      if(node.content.length>LIMITS.nodeChars){limit('SCAN_LIMIT');continue;}
      const m=overlap(terms,node);
      if(m.matchedTerms.length<2)continue;
      if(state==='CURRENT')liveMatches.push({id:node.id,matchedTerms:m.matchedTerms});
      else if(m.matchedTerms.length/terms.length>=.5&&edgeVisible(node))sources.push({node:nodeRef(node),...m});
    }
  }
  sources.sort((a,b)=>a.node.id.localeCompare(b.node.id));
  if(sources.length>LIMITS.sources)limit('OUTPUT_LIMIT');
  report.sourceObservations=sources.slice(0,LIMITS.sources);
  if(options.sourceId===undefined){
    if(sources.length>1)reasons.add('MULTIPLE_MATCHED_SOURCES');
    // Discovery never emits target identifiers, paths or terminal recommendations.
    if(report.truncated||intentWarning)report.status='UNRESOLVED';
    else if(sources.length){reasons.add('SOURCE_SELECTION_NEEDED');report.status='SOURCE_SELECTION_REQUIRED';}
    else report.status='NO_STORED_LINK_MATCH';
    return finish();
  }
  const selected=corpus.nodes.get(options.sourceId);
  if(!selected||!inScope(selected)||rule(selected)||versionState(selected,now)!=='RETIRED'){
    reasons.add('SOURCE_NOT_ELIGIBLE_OR_OUT_OF_SCOPE');return finish();
  }
  if(selected.content.length>LIMITS.nodeChars){limit('SCAN_LIMIT');return finish();}
  const source=sourceRef(terms,selected);
  if(source.matchedTerms.length<2){reasons.add('SOURCE_QUERY_MISMATCH');return finish();}
  report.selectedSource=source;
  if(source.missingTerms.length)reasons.add('EXTRA_QUERY_TERMS');
  if(sources.some(s=>s.node.id!==selected.id))reasons.add('MULTIPLE_MATCHED_SOURCES');

  const terminals=new Set<string>();
  type Pending={ids:string[];edges:ReplacementEvidenceEdge[]};
  const pending:Pending[]=[{ids:[selected.id],edges:[]}];
  let examined=0;
  const addPath=(path:Pending,state:ReplacementEvidencePath['terminalState'])=>{
    if(!path.edges.length)return;
    if(report.paths.length>=LIMITS.paths){limit('OUTPUT_LIMIT');return;}
    report.paths.push({nodeIds:path.ids,edges:path.edges,terminalState:state});
  };
  for(let i=0;i<pending.length;i++){
    if(report.paths.length>=LIMITS.paths){limit('OUTPUT_LIMIT');break;}
    const path=pending[i], id=path.ids[path.ids.length-1], node=corpus.nodes.get(id)!;
    if(node.source_authority!=='USER_STATED')reasons.add('INFERRED_ENDPOINT');
    if(!node.topic||!selected.topic)reasons.add('MISSING_TOPIC_METADATA');
    else if(node.topic!==selected.topic)reasons.add('CROSS_TOPIC_PATH');
    if(node.session_id&&selected.session_id&&node.session_id!==selected.session_id)reasons.add('CROSS_SESSION_PATH');
    const state=versionState(node,now);
    if(id!==selected.id&&state==='CURRENT'){terminals.add(id);addPath(path,'CURRENT');continue;}
    if(state!=='RETIRED'){reasons.add('FUTURE_OR_INVALID_VERSION');addPath(path,'UNRESOLVED');continue;}
    if(path.edges.length>=LIMITS.pathDepth){limit('PATH_LIMIT');addPath(path,'UNRESOLVED');continue;}
    let extended=false;
    for(const edge of corpus.outEdges.get(id)??[]){
      if(++examined>LIMITS.pathEdges){limit('PATH_LIMIT');break;}
      if(edge.kind!=='REPLACED_BY')continue;
      if(edge.from_id!==id||!Number.isSafeInteger(edge.id)||edge.id<=0||path.ids.includes(edge.to_id)){
        reasons.add('CYCLE_OR_INVALID_EDGE');continue;
      }
      const successor=corpus.nodes.get(edge.to_id);
      // Never reveal the identity or contents of a node beyond the requested scope.
      if(!successor||!inScope(successor)){reasons.add('OUT_OF_SCOPE_OR_UNAVAILABLE_PATH');continue;}
      if(rule(successor)){reasons.add('RULE_PATH');continue;}
      extended=true;pending.push({ids:[...path.ids,successor.id],edges:[...path.edges,edgeRef(edge)]});
    }
    if(examined>LIMITS.pathEdges){addPath(path,'UNRESOLVED');break;}
    if(!extended)addPath(path,'RETIRED_DEAD_END');
  }
  if(terminals.size===0)reasons.add('NO_VISIBLE_CURRENT_TERMINAL');
  if(terminals.size>1)reasons.add('AMBIGUOUS_TERMINALS');
  // One current terminal and a dead/incomplete alternative path still means unresolved.
  if(report.paths.some(p=>p.terminalState!=='CURRENT'))reasons.add('INCOMPLETE_ALTERNATIVE_PATH');
  if(report.paths.filter(p=>p.terminalState==='CURRENT').length>1)reasons.add('MULTIPLE_STORED_PATHS');
  const competitors=liveMatches.filter(m=>!terminals.has(m.id)).sort((a,b)=>a.id.localeCompare(b.id));
  if(competitors.length)reasons.add('COMPETING_LIVE_MATCH');
  if(competitors.length>LIMITS.competitors)limit('OUTPUT_LIMIT');
  report.competingLiveMatches=competitors.slice(0,LIMITS.competitors);
  // No automatic target preview, even with an explicit source selection and
  // apparently unique path. Adversarial probes found incorrect stored links
  // and hidden user intent that passed the lexical/topology gates. REVIEW_REQUIRED
  // only describes the availability of an unambiguous stored link to inspect;
  // the caller may inspect existing records separately, under existing access.
  if(reasons.size===0&&terminals.size===1)report.status='REVIEW_REQUIRED';
  return finish();
}
