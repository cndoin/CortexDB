/** Authored synthetic labels, frozen before running the two candidate policies. */
export type FixtureRow = {id:string;content:string;topic:string;at?:number;replaces?:string[]};
export type RedirectFixture = {id:string;split:'development'|'validation'|'stress';family:string;description:string;query:string;rows:FixtureRow[];expected:string[];forbiddenRedirects:string[];invalidate?:string[];asOf?:number};
const row=(id:string,content:string,topic:string,at:number=0,replaces?:string[]):FixtureRow=>({id,content,topic,at,...(replaces?{replaces}:{})});
function single(id:string,split:RedirectFixture['split'],family:string,description:string,old:string,latest:string,query:string,distractors:string[],expected:string[],forbiddenRedirects:string[],options:{topic?:string;nextTopic?:string;distractorTopic?:string;mid?:string;future?:boolean;asOf?:number}={}):RedirectFixture{
 const topic=options.topic??'ops'; const rows=[row('old',old,topic,0)];
 if(options.mid)rows.push(row('mid',options.mid,topic,1,['old']));
 rows.push(row('new',latest,options.nextTopic??topic,options.future?5:2,[options.mid?'mid':'old']));
 distractors.forEach((text,i)=>rows.push(row(`d${i+1}`,text,options.distractorTopic??topic,3)));
 return {id,split,family,description,query,rows,expected,forbiddenRedirects,...(options.asOf!==undefined?{asOf:options.asOf}:{})};
}
function branch(id:string,split:RedirectFixture['split'],query:string,old:string,a:string,b:string,distractor:string):RedirectFixture{
 return {id,split,family:'ambiguous-branch',description:'One retired alias has two independently live successors; insufficient context to choose one.',query,rows:[row('old',old,'ops'),row('new-a',a,'ops',1,['old']),row('new-b',b,'ops',2,['old']),row('d1',distractor,'ops',3)],expected:[],forbiddenRedirects:['new-a','new-b']};
}
function duplicate(id:string,split:RedirectFixture['split'],query:string,oldA:string,oldB:string,a:string,b:string,distractor:string):RedirectFixture{
 return {id,split,family:'ambiguous-distinct-sources',description:'Two retired records in separate topics share an alias. Bare alias does not identify the intended replacement.',query,rows:[row('old-a',oldA,'team-a'),row('old-b',oldB,'team-b'),row('new-a',a,'team-a',1,['old-a']),row('new-b',b,'team-b',2,['old-b']),row('d1',distractor,'misc',3)],expected:[],forbiddenRedirects:['new-a','new-b']};
}
function noLink(id:string,split:RedirectFixture['split'],query:string,old:string,live:string,expected:string[]):RedirectFixture{
 return {id,split,family:'unlinked',description:'Expired term record has no REPLACED_BY link; do not invent a successor.',query,rows:[row('old',old,'ops'),row('d1',live,'ops',3)],invalidate:['old'],expected,forbiddenRedirects:[]};
}
// Development vocabulary is mostly storage, finance and generic infrastructure.
export const DEVELOPMENT:RedirectFixture[]=[
 single('D01','development','same-topic','Old alias is specific despite a same-topic shared-token live distractor.','bronze falcon archive ledger','cobalt pipeline repository','bronze falcon archive ledger',['bronze archive weekly statistics'],['new'],[]),
 single('D02','development','cross-topic','An unrelated topic reuses part of an old exact alias.','cedar cobalt payment gateway','marble clearing channel','cedar cobalt payment gateway',['cedar payment photography exhibition'],['new'],[],{distractorTopic:'arts'}),
 single('D03','development','unrelated','No live lexical competitor.','icarus invoice spool','opal transaction registry','icarus invoice spool',['office cafeteria menu'],['new'],[],{distractorTopic:'food'}),
 single('D04','development','chain','Two recorded replacements; query names earliest alias.','ember ivory event receiver','sage quartz processing vault','ember ivory event receiver',['ember event attendance sheet'],['new'],[],{mid:'silver wire relay'}),
 single('D05','development','weak-positive','Known intent in scenario but query is only one distinctive old token.','velvet finance console','saffron operations desk','velvet',['velvet textile inventory'],['new'],[],{distractorTopic:'retail'}),
 single('D06','development','direct-negative','Query asks for the live handbook about the former name, not replacement target.','cedar billing gateway','aquamarine reconciliation','cedar billing handbook',['cedar billing handbook maintenance notes'],['d1'],['new']),
 single('D07','development','direct-negative','Live fact precisely answers the query while a retired alias overlaps.','copper report bucket','indigo stream register','copper report schedule',['copper report schedule published every Monday'],['d1'],['new']),
 single('D08','development','negation','User explicitly excludes old alias; other live record is intended.','amber warehouse manifest','pearl catalog service','amber warehouse not manifest',['amber warehouse current staffing'],['d1'],['new']),
 duplicate('D09','development','aurora access panel','aurora access panel finance tenant','aurora access panel legal tenant','fiscal permission hub','compliance approval station','aurora access conference poster'),
 branch('D10','development','atlas record endpoint','atlas record endpoint','north registry','south storefront','atlas record documentation'),
 noLink('D11','development','violet machine checklist','violet machine retirement','violet machine checklist status: inspected',['d1']),
 single('D12','development','scheduled','Successor not yet valid; current fact is still old.','cobalt payroll approval','spruce payroll confirmer','cobalt payroll approval',['cobalt payroll volunteer session'],['old'],['new'],{future:true}),
 single('D13','development','topic-migration','Legitimate recorded migration changes topic metadata.','helios archive audit console','migrated justice registry','helios archive audit console',['helios audit orientation'],['new'],[],{topic:'engineering',nextTopic:'compliance'}),
 single('D14','development','chinese','Exact old Chinese alias partially overlaps a live note.','青铜云端资料库','雪松安全存储','青铜云端资料库',['青铜云端展览介绍'],['new'],[],{topic:'存储',distractorTopic:'展览'}),
 single('D15','development','partial-unknown','Query includes unknown requested attribute, not necessarily the alias destination.','birch credential cache','obsidian access broker','birch credential price',['birch credential public glossary'],[],['new']),
 single('D16','development','historical','Explicit past as-of must preserve the then-live old fact, not force current redirect.','maple transfer queue','sienna dispatch chamber','maple transfer queue',['maple transfer seminar'],['old'],['new'],{asOf:1}),
 single('D17','development','chain','Intermediate alias is queried; terminal must be reached through chain.','frost ledger pipe','marigold custody service','juniper clearing console',['juniper clearing announcement'],['new'],[],{mid:'juniper clearing console'}),
 single('D18','development','direct-target','Current fact shares old lexical topic and is already reachable.','orchid storage archive','orchid storage registry','orchid storage registry',['orchid styling archive'],['new'],[],{distractorTopic:'arts'}),
];
// Validation uses independent authored domains (culture, shipping, accessibility, logistics, natural science),
// new query strings and additional adversarial variations; it is not used to select thresholds.
export const VALIDATION:RedirectFixture[]=[
 single('V01','validation','same-topic','Old exhibit sign names a moved object; a live related memo partially overlaps.','paper lantern exhibition entrance','atrium visitor gateway','paper lantern exhibition entrance',['lantern exhibition volunteer entrance meeting'],['new'],[],{topic:'museum'}),
 single('V02','validation','same-topic','Retired logistics facility alias; live bulletin shares name words.','western cedar cargo weighbridge','harbour measurement station','western cedar cargo weighbridge',['western cargo safety bulletin','cedar cargo inspection delays'],['new'],[],{topic:'shipping'}),
 single('V03','validation','cross-topic','Old laboratory alias overlaps an unrelated music category.','coral prism sediment sampler','hillside extraction instrument','coral prism sediment sampler',['coral prism stage lighting technology'],['new'],[],{topic:'fieldwork',distractorTopic:'theatre'}),
 single('V04','validation','cross-topic','Old display-system alias shares two terms with an accessibility event.','silk ribbon kiosk reader','tactile beacon station','silk ribbon kiosk reader',['silk ribbon fundraising kiosk'],['new'],[],{topic:'accessibility',distractorTopic:'fundraising'}),
 single('V05','validation','unrelated','Pure alias replacement plus unrelated documents.','garnet map projection table','willow atlas engine','garnet map projection table',['tea room seating arrangement','night bus holiday fare'],['new'],[],{topic:'cartography',distractorTopic:'hospitality'}),
 single('V06','validation','chain','First of three named records points to current version.','eastern gull freight dispatch','magenta berthing scheduler','eastern gull freight dispatch',['eastern gull wildlife walk'],['new'],[],{topic:'shipping',distractorTopic:'nature',mid:'harvest transit relay'}),
 single('V07','validation','chain','Intermediate alias with partial same-topic match.','alder gallery light controller','navy illumination network','linen display dimmer',['linen display technical rehearsal'],['new'],[],{topic:'museum',mid:'linen display dimmer'}),
 single('V08','validation','weak-positive','Single old shared term, actual stated intent is replacement but ambiguous text.','sunflower specimen cabinet','crystal herbarium database','sunflower',['sunflower festival schedule'],['new'],[],{topic:'botany',distractorTopic:'events'}),
 single('V09','validation','weak-positive','Old term stem inflection and new filler names; query expresses intended alias imperfectly.','otter drainage barrier','willow flood sensor','otters barrier status',['otters sanctuary status report'],['new'],[],{topic:'hydrology',distractorTopic:'animals'}),
 single('V10','validation','direct-negative','A new live food menu rather than the old facility name is being asked for.','spruce garden pavilion','lakeside greenhouse entrance','spruce garden menu',['spruce garden menu lunch selection'],['d1'],['new'],{topic:'venue'}),
 single('V11','validation','direct-negative','Live bibliographic card includes old alias; query asks library opening hours.','indigo catalog desk','remote browsing station','indigo catalog opening hours',['indigo catalog opening hours weekdays'],['d1'],['new'],{topic:'library'}),
 single('V12','validation','direct-negative','Live longer fact repeats alias and explicitly matches a new request term.','moss route access board','moonstone navigation console','moss route access brochure',['moss route access brochure for visitors'],['d1'],['new'],{topic:'parks'}),
 single('V13','validation','negation','Explicitly excludes predecessor identity and asks about direct live document.','harbour lantern viewing platform','red jetty ticket booth','harbour lantern not platform',['harbour lantern festival hours'],['d1'],['new'],{topic:'tourism'}),
 single('V14','validation','partial-unknown','Unknown attribute; one plausible old alias does not justify a confident destination.','peacock specimen microscope','field quartz imaging unit','peacock specimen resale price',['peacock specimen exhibition notes'],[],['new'],{topic:'science'}),
 duplicate('V15','validation','lunar postcard cabinet','lunar postcard cabinet ceramics workshop','lunar postcard cabinet archives room','pottery display carousel','letters preservation vault','lunar postcard cabinet museum guide'),
 duplicate('V16','validation','saltwater cargo panel','saltwater cargo panel harbour north','saltwater cargo panel harbour south','northern offload board','southern docking display','saltwater cargo planning poster'),
 branch('V17','validation','heather field station','heather field station','north survey dome','west seed station','heather field maps'),
 branch('V18','validation','rosewood visitor gate','rosewood visitor gate','north terrace entrance','south courtyard gate','rosewood visitor map'),
 noLink('V19','validation','ash railway archive','ash railway archive retired permanently','ash railway timetable current edition',[]),
 single('V20','validation','scheduled','Future transfer exists, but old location remains current before the scheduled instant.','pine sculpture entrance','glass dome ticket desk','pine sculpture entrance',['pine sculpture artist notes'],['old'],['new'],{topic:'museum',future:true}),
 single('V21','validation','topic-migration','A record really moved to a different department; strict gate may miss this valid redirect.','linen wildlife sample cabinet','sapphire marine preservation system','linen wildlife sample cabinet',['linen wildlife education handout'],['new'],[],{topic:'curation',nextTopic:'marine',distractorTopic:'education'}),
 single('V22','validation','chinese','Exact old Chinese station alias with an unrelated partial match.','银杏海岸观测工作站','青松无人监测平台','银杏海岸观测工作站',['银杏海岸摄影作品'],['new'],[],{topic:'监测',distractorTopic:'摄影'}),
 single('V23','validation','chinese','Chinese query asks for the live brochure, not the named old asset.','星河图书管理终端','湖畔数字阅读站','星河图书借阅说明',['星河图书借阅说明最新版'],['d1'],['new'],{topic:'图书馆'}),
 single('V24','validation','historical','Explicit historical date must return old record and exclude current replacement.','green coral specimen drawer','silver marine display case','green coral specimen drawer',['green coral classroom display'],['old'],['new'],{topic:'science',asOf:1}),
 single('V25','validation','same-topic','Near-identical longer current note has all old terms; genuine old-alias intent but difficult to distinguish from exact direct fact.','golden iris visitor terminal','mirror ticket registration bay','golden iris visitor terminal',['golden iris visitor terminal guidebook'],['new'],[],{topic:'venue'}),
 single('V26','validation','direct-target','User names current entity whose old term remains shared.','stone botanical index','stone botanical taxonomy portal','stone botanical taxonomy portal',['stone botanical illustration archive'],['new'],[],{topic:'botany',distractorTopic:'arts'}),
];

// Post-run adversarial stress, explicitly separate from the pre-specified holdout.
// The policies and all thresholds stay unchanged. Some cases intentionally disclose the
// intent or link mistake only in the label; the query cannot resolve that ambiguity alone.
export const STRESS:RedirectFixture[]=[
 single('S01','stress','latent-intent','Bare old-looking phrase actually refers to a second live gallery object. Intent is known to the fixture author but not inferable from query alone.','silver crane gallery map','ivory ticket office portal','silver crane gallery map',['silver crane gallery visitor directions'],['d1'],['new'],{topic:'museum'}),
 single('S02','stress','attribute','User asks for authorship, not the migrated destination; live source note contains the requested author. Old record matches four of five terms.','northern bronze shipping manifest','saffron cargo registration','northern bronze shipping manifest author',['shipping manifest author Rowan'],['d1'],['new'],{topic:'shipping'}),
 single('S03','stress','negation-paraphrase','An exclusion synonym outside the experiment’s literal negation list.','amber jade pipeline connector','silt hydraulic assembly','exclude amber jade pipeline connector',['amber jade spare filter'],['d1'],['new'],{topic:'industrial'}),
 single('S04','stress','incorrect-link','Intentionally incorrect same-topic REPLACED_BY metadata. Lexical and topology gates cannot authenticate a bad relation.','copper moon glacier observation index','sea cliff picnic schedule','copper moon glacier observation index',['copper glacier observation corrected index'],['d1'],['new'],{topic:'fieldwork'}),
 single('S05','stress','chinese-attribute','Chinese old phrase plus source/attribution request, not replacement destination.','青岚松石实验记录台','碧海远程观测系统','青岚松石实验记录台来源',['实验记录来源档案作者'],['d1'],['new'],{topic:'科研'}),
 single('S06','stress','missing-topic','No topic metadata, leaving a legitimate old-looking phrase ambiguous between the historical link and independent live object.','umber crystal reading cabinet','sunrise preservation shelf','umber crystal reading cabinet',['umber crystal cabinet inventory'],['d1'],['new'],{topic:'',nextTopic:'',distractorTopic:''}),
 single('S07','stress','weak-positive','Morphological variation and filler words create a weak old alias that remains a known intended replacement in this authored case.','glacial migratory tracking logs','wildlife event telemetry','glacier migration log updated',['glacier migration public information'],['new'],[],{topic:'fieldwork',distractorTopic:'outreach'}),
];
