/** Independent ledger-only SQLite read diagnostic. No user DB, app write throughput, or production claim. */
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { readActivityHeatmap,parseActivityHeatmap, type ActivityHeatmap } from '../app/lib/activity-heatmap.js';
import { readActivityDistribution,parseActivityDistribution, type ActivityDistribution } from '../app/lib/activity-distribution.js';

const DAY=86_400_000,HOUR=3_600_000,NOW=Date.parse('2026-12-27T15:37:19.123Z'),TODAY=Math.floor(NOW/DAY)*DAY;
const DAYS=[7,30] as const;
type Days=typeof DAYS[number];
type Metric='hourly'|'distribution';
type Cell={commits:number;operations:number};
type Reference={hourly:(Cell|null)[];matrix:Cell[][];totals:Cell;excluded:{beforeWindow:number;future:number;malformed:number};ledgerCommits:number};
const SIZES=process.argv.includes('--small')?[1000,10_000]:[1000,10_000,100_000,250_000];
const REPEATS=5;
const baselineArg=process.argv.indexOf('--baseline-dir');
assert.ok(baselineArg>=0&&process.argv[baselineArg+1],'Usage: --baseline-dir /path/to/clean/baseline/checkout');
const baselineDir=resolve(process.argv[baselineArg+1]);
const baselineSha=execFileSync('git',['-C',baselineDir,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
assert.ok(['f923e3a45ea47f8b24b7299463583ad155fcfd15','0a9766a7aaca422739d9976348ba58161e4def7a'].includes(baselineSha), 'use the measured local snapshot or the equivalent verified remote tree');
const expectedBaselineReaders=[
 ['app/lib/activity-heatmap.ts','10a1e08ff77449b21d40d97d631dc2495d69d964'],
 ['app/lib/activity-distribution.ts','476611ddfc6592d117cbc35fe5b1913f3a326482'],
] as const;
for(const [path,blob] of expectedBaselineReaders) assert.equal(execFileSync('git',['-C',baselineDir,'rev-parse','HEAD:'+path],{encoding:'utf8'}).trim(),blob);

assert.equal(execFileSync('git',['-C',baselineDir,'diff','--name-only','HEAD','--','app/lib/activity-heatmap.ts','app/lib/activity-distribution.ts'],{encoding:'utf8'}).trim(),'','baseline readers must be clean');
const oldHeatmap=await import(pathToFileURL(join(baselineDir,'app/lib/activity-heatmap.ts')).href) as typeof import('../app/lib/activity-heatmap.js');
const oldDistribution=await import(pathToFileURL(join(baselineDir,'app/lib/activity-distribution.ts')).href) as typeof import('../app/lib/activity-distribution.js');
type Variant='baseline'|'candidate';
const root=mkdtempSync(join(process.cwd(),'.ledger-heatmap-probe-'));
const blank=():Cell=>({commits:0,operations:0});
const start=(days:Days)=>TODAY-(days-1)*DAY;
function reference(days:Days):Reference{
 const hourly=Array.from({length:days*24},(_,i)=>start(days)+i*HOUR>NOW?null:blank());
 return {hourly,matrix:Array.from({length:7},()=>Array.from({length:days},blank)),totals:blank(),excluded:{beforeWindow:0,future:0,malformed:0},ledgerCommits:0};
}
const malformed=['now','15:00:00','2026-02-30T00:00:00Z','2026-12-27T24:00:00Z','2026-12-27T02:00:00','2026-12-27T02:00:00.1234Z','invalid timestamp','2026-12-27T02:00:00+99:00'];
function isoWithOffset(time:number,offsetMinutes:number):string{
 const absolute=Math.abs(offsetMinutes), sign=offsetMinutes<0?'-':'+';
 return new Date(time+offsetMinutes*60_000).toISOString().replace('Z',`${sign}${String(Math.floor(absolute/60)).padStart(2,'0')}:${String(absolute%60).padStart(2,'0')}`);
}
function sample(i:number):{timestamp:string;time:number|null;operations:number}{
 // Boundary rows explicitly cover start and cutoff on both windows, including offset-based UTC date rollover.
 const boundaries=[{time:NOW,offset:480},{time:NOW+1,offset:-300},{time:start(7),offset:-300},{time:start(7)-1,offset:480},{time:start(30),offset:480},{time:start(30)-1,offset:-300},{time:TODAY,offset:-300},{time:TODAY-1,offset:480},{time:NOW+2*DAY,offset:480}];
 const bandSelector=i%100;
 const operations=bandSelector===0?101:bandSelector===1?99:bandSelector===2?25:bandSelector===3?24:bandSelector===4?10:bandSelector===5?9:bandSelector<11?5:bandSelector<21?4:bandSelector<36?2:bandSelector<76?1:0;
 if(i<boundaries.length){const b=boundaries[i];return{timestamp:isoWithOffset(b.time,b.offset),time:b.time,operations};}
 if(i<boundaries.length+malformed.length)return{timestamp:malformed[i-boundaries.length],time:null,operations};
 const category=i%100;
 if(category===0)return{timestamp:malformed[Math.floor(i/100)%malformed.length],time:null,operations};
 let time:number;
 // Deterministically spread records, with no random seed or use of the system clock.
 const offset=(Math.imul(i+1,2654435761)>>>0)/4294967296;
 if(category<3)time=NOW+1+Math.floor(offset*3*DAY);
 else if(category<25)time=start(7)+Math.floor(offset*(NOW-start(7)+1));
 else if(category<55)time=start(30)+Math.floor(offset*(start(7)-start(30)));
 else time=start(30)-1-Math.floor(offset*65*DAY);
 // Explicit timezone offsets exercise the runtime's strict validation; expected times come directly from construction.
 const timestamp=i%13===0?isoWithOffset(time,480):i%17===0?isoWithOffset(time,-330):new Date(time).toISOString();
 return{timestamp,time,operations};
}
function band(n:number):number{return n===0?0:n===1?1:n<=4?2:n<=9?3:n<=24?4:n<=99?5:6;}
function add(ref:Reference,days:Days,time:number|null,operations:number){
 ref.ledgerCommits++;
 if(time===null){ref.excluded.malformed++;return;}
 if(time>NOW){ref.excluded.future++;return;}
 if(time<start(days)){ref.excluded.beforeWindow++;return;}
 const hour=Math.floor((time-start(days))/HOUR), date=Math.floor((time-start(days))/DAY);
 for(const cell of [ref.hourly[hour],ref.matrix[band(operations)][date],ref.totals]){
  assert.ok(cell);cell.commits++;cell.operations+=operations;
 }
}
function verify(metric:Metric,days:Days,actual:ActivityHeatmap|ActivityDistribution,expected:Reference){
 if(metric==='hourly'){
  const h=actual as ActivityHeatmap;
  assert.ok(parseActivityHeatmap(h,days));
  assert.deepEqual(h.cells,expected.hourly);
  assert.equal(h.unplaced,expected.excluded.malformed);
  assert.deepEqual(h.cells.reduce((sum:Cell,cell)=>({commits:sum.commits+(cell?.commits??0),operations:sum.operations+(cell?.operations??0)}),blank()),expected.totals);
 }else{
  const d=actual as ActivityDistribution;
  assert.ok(parseActivityDistribution(d,days));
  assert.deepEqual(d.rows.map(row=>row.cells),expected.matrix);
  assert.deepEqual(d.totals,expected.totals);assert.deepEqual(d.excluded,expected.excluded);assert.equal(d.ledgerCommits,expected.ledgerCommits);
 }
}
const schema=`CREATE TABLE memory_commits(id INTEGER PRIMARY KEY AUTOINCREMENT,hash TEXT NOT NULL UNIQUE,message TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,parent_id INTEGER REFERENCES memory_commits(id),reverted INTEGER NOT NULL DEFAULT 0,rollback_format INTEGER NOT NULL DEFAULT 1);
CREATE TABLE commit_ops(id INTEGER PRIMARY KEY AUTOINCREMENT,commit_id INTEGER NOT NULL REFERENCES memory_commits(id) ON DELETE CASCADE,seq INTEGER NOT NULL,op TEXT NOT NULL,target_kind TEXT NOT NULL,target_id TEXT NOT NULL,before_json TEXT,after_json TEXT);
CREATE INDEX idx_ops_commit ON commit_ops(commit_id,seq);`;
function query(metric:Metric,db:Database.Database,days:Days,variant:Variant){return variant==='baseline'?(metric==='hourly'?oldHeatmap.readActivityHeatmap(db,days,NOW):oldDistribution.readActivityDistribution(db,days,NOW)):(metric==='hourly'?readActivityHeatmap(db,days,NOW):readActivityDistribution(db,days,NOW));}
/** Capture actual SQL and actual bindings via the production readers. Only EXPLAIN is added afterward. */
function queryPlans(db:Database.Database,metric:Metric,days:Days,variant:Variant){
 const captured:{sql:string;args:unknown[]}[]=[];
 const wrapper=new Proxy(db,{get(target,prop){
   if(prop==='prepare')return(sql:string)=>{
    const statement=target.prepare(sql);
    const p=new Proxy(statement,{get(st,key){
      if(key==='all'||key==='get'||key==='run'||key==='iterate')return(...args:unknown[])=>{captured.push({sql,args});return (st[key] as (...a:unknown[])=>unknown).apply(st,args);};
      if(key==='pluck'||key==='raw'||key==='expand')return(...args:unknown[])=>{(st[key] as (...a:unknown[])=>unknown).apply(st,args);return p;};
      const v=Reflect.get(st,key,st);return typeof v==='function'?v.bind(st):v;
    }});
    return p;
   };
   const v=Reflect.get(target,prop,target);return typeof v==='function'?v.bind(target):v;
 }});
 query(metric,wrapper,days,variant);
 return captured.map(({sql,args})=>({sqlSha256:createHash('sha256').update(sql).digest('hex'),bindings:args,plan:db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args)}));
}
function time<T>(fn:()=>T){const cpuStart=process.cpuUsage();const before=performance.now();const result=fn();const ms=performance.now()-before;const cpu=process.cpuUsage(cpuStart);return{result,ms,cpuMs:(cpu.user+cpu.system)/1000};}
function summary(ns:number[]){const sorted=[...ns].sort((a,b)=>a-b);return{min:sorted[0],median:sorted[Math.floor(sorted.length/2)],max:sorted.at(-1),samples:ns};}
const output:unknown[]=[];
try{
 for(const n of SIZES){
  const path=join(root,`ledger-${n}.db`), refs=new Map(DAYS.map(d=>[d,reference(d)]));
  const writer=new Database(path);
  let opRows=0;
  try{
   writer.pragma('foreign_keys = ON');writer.pragma('journal_mode = WAL');writer.pragma('synchronous = FULL');writer.exec(schema);
   const commit=writer.prepare('INSERT INTO memory_commits(id,hash,message,created_at,reverted,rollback_format) VALUES (?,?,?,?,?,2)');
   const op=writer.prepare("INSERT INTO commit_ops(commit_id,seq,op,target_kind,target_id) VALUES (?,?,'synthetic','node','synthetic-fixture')");
   writer.transaction(()=>{
    for(let i=0;i<n;i++){
     const {timestamp,time,operations}=sample(i);commit.run(i+1,`fixture-${i}`,'synthetic',timestamp,i%19===0?1:0);
     for(let seq=0;seq<operations;seq++)op.run(i+1,seq);
     opRows+=operations;for(const d of DAYS)add(refs.get(d)!,d,time,operations);
    }
   })();
   assert.equal(writer.prepare('SELECT COUNT(*) FROM commit_ops').pluck().get(),opRows);
   assert.equal(writer.prepare('SELECT COUNT(*) FROM memory_commits').pluck().get(),n);
  }finally{writer.close();}
  const cases:unknown[]=[];
  // Alternate order across sizes; each combination gets a fresh read-only connection,
  // and first query is measured separately. The operating-system page cache is NOT evicted.
  const combos=(n===1000||n===100_000?['hourly','distribution']:['distribution','hourly']).flatMap(metric=>DAYS.map(days=>({metric:metric as Metric,days})));
  for(const {metric,days} of combos){
   const expected=refs.get(days)!;
   // Fresh read-only connection per first-call measurement. OS cache is not evicted.
   const first:Partial<Record<Variant,{ms:number;cpuMs:number}>>={};
   const variants:Variant[]=(n===1000||n===100_000)?['baseline','candidate']:['candidate','baseline'];
   for(const variant of variants){
    const firstDb=new Database(path,{readonly:true});
    try{const r=time(()=>query(metric,firstDb,days,variant));verify(metric,days,r.result,expected);first[variant]={ms:r.ms,cpuMs:r.cpuMs};}
    finally{firstDb.close();}
   }
   const db=new Database(path,{readonly:true});
   try{
    // Untimed warm-up for both implementations. Paired measurements alternate execution order.
    for(const variant of variants)verify(metric,days,query(metric,db,days,variant),expected);
    const pairs:{order:Variant[];baseline:{ms:number;cpuMs:number};candidate:{ms:number;cpuMs:number}}[]=[];
    for(let rep=0;rep<REPEATS;rep++){
     const order:Variant[]=rep%2===0?[...variants]:[...variants].reverse();
     const measured:Partial<Record<Variant,{result:ActivityHeatmap|ActivityDistribution;ms:number;cpuMs:number}>>={};
     for(const variant of order){const r=time(()=>query(metric,db,days,variant));verify(metric,days,r.result,expected);measured[variant]=r;}
     assert.deepEqual(measured.baseline!.result,measured.candidate!.result);
     pairs.push({order,baseline:{ms:measured.baseline!.ms,cpuMs:measured.baseline!.cpuMs},candidate:{ms:measured.candidate!.ms,cpuMs:measured.candidate!.cpuMs}});
    }
    const summaries=Object.fromEntries((['baseline','candidate'] as const).map(v=>[v,{wallMs:summary(pairs.map(p=>p[v].ms)),cpuMs:summary(pairs.map(p=>p[v].cpuMs))}]));
    cases.push({metric,days,firstAfterReopen:first,pairs,summaries,pairedWallRatio:summary(pairs.map(p=>p.candidate.ms/p.baseline.ms)),pairedCpuRatio:summary(pairs.map(p=>p.candidate.cpuMs/p.baseline.cpuMs)),totals:expected.totals,excluded:expected.excluded,ledgerCommits:n,validatedReads:2+2+2*REPEATS,pairwiseExactMatches:REPEATS,queryPlans:{baseline:queryPlans(db,metric,days,'baseline'),candidate:queryPlans(db,metric,days,'candidate')}});
   }finally{db.close();}
  }
  const db=new Database(path,{readonly:true});
  const sqlite=db.prepare('SELECT sqlite_version()').pluck().get();
  const quickCheck=db.pragma('quick_check',{simple:true});db.close();
  assert.equal(quickCheck,'ok');
  output.push({commits:n,operations:opRows,databaseBytes:statSync(path).size,sqlite,quickCheck,cases});
  rmSync(path,{force:true});rmSync(path+'-wal',{force:true});rmSync(path+'-shm',{force:true});
 }
 console.log(JSON.stringify({kind:'paired real baseline and no-schema candidate SQLite readers; synthetic ledger only',baselineSha,runtime:{node:process.version,platform:process.platform,arch:process.arch,availableParallelism:availableParallelism()},asOf:new Date(NOW).toISOString(),warmPairs:REPEATS,fixture:'deterministic valid UTC/numeric-offset/future/malformed dates, boundary ms, weighted op bands; ledger tables only',timing:'actual synchronous reader call, excludes opening connection and independent reference checks; first after read-only connection reopen, OS cache not evicted; warm pairs alternate order on same connection; wall+process CPU; shared-host load; no production throughput claim',results:output},null,2));
}finally{rmSync(root,{recursive:true,force:true});}
