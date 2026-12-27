/** Reconcile moving HTTP time windows using the pinned baseline reader at each response's asOf. */
import assert from "node:assert/strict";
import fs from "node:fs";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {resolve,join} from "node:path";
import {pathToFileURL} from "node:url";
import Database from "better-sqlite3";
const [baselineArg,fixtureArg,inputArg]=process.argv.slice(2);
assert.ok(baselineArg&&fixtureArg&&inputArg,"usage: verify-ledger-http.ts <baseline-checkout> <synthetic-fixture> <results.json>");
const baseline=resolve(baselineArg);
for(const [path,blob] of [["app/lib/activity-heatmap.ts","10a1e08ff77449b21d40d97d631dc2495d69d964"],["app/lib/activity-distribution.ts","476611ddfc6592d117cbc35fe5b1913f3a326482"]]){
 assert.equal(execFileSync("git",["-C",baseline,"rev-parse","HEAD:"+path],{encoding:"utf8"}).trim(),blob);
 assert.equal(execFileSync("git",["-C",baseline,"diff","--name-only","HEAD","--",path],{encoding:"utf8"}).trim(),"");
}
const {readActivityHeatmap}=await import(pathToFileURL(join(baseline,"app/lib/activity-heatmap.ts")).href) as typeof import("../app/lib/activity-heatmap.js");
const {readActivityDistribution}=await import(pathToFileURL(join(baseline,"app/lib/activity-distribution.ts")).href) as typeof import("../app/lib/activity-distribution.js");
const input=JSON.parse(fs.readFileSync(inputArg,"utf8"));
const db=new Database(fixtureArg,{readonly:true});
const omit=(x:any)=>{const {asOf,...r}=x;return r};
function ref(route:string,days:7|30,at:string){
 return route==="activity-heatmap"?readActivityHeatmap(db,days,Date.parse(at)):readActivityDistribution(db,days,Date.parse(at));
}
function summary(route:string,p:any){
 if(route==="activity-heatmap")return {commits:p.cells.reduce((n:number,c:any)=>n+(c?.commits??0),0),operations:p.cells.reduce((n:number,c:any)=>n+(c?.operations??0),0),unplaced:p.unplaced};
 return {...p.totals,excluded:p.excluded,ledgerCommits:p.ledgerCommits};
}
const outputs=[];let countChecks=0,pairChecks=0;
try{
 for(const series of input.results){
  for(const row of series.firstRequests){assert.deepEqual(row.counts,summary(series.route,ref(series.route,series.days,row.asOf)));countChecks++;}
  const pairs=[];
  for(const p of series.pairs){
   const a=ref(series.route,series.days,p.results.baseline.asOf),b=ref(series.route,series.days,p.results.hourly.asOf);
   assert.deepEqual(p.results.baseline.counts,summary(series.route,a));countChecks++;
   assert.deepEqual(p.results.hourly.counts,summary(series.route,b));countChecks++;
   const equal=JSON.stringify(omit(a))===JSON.stringify(omit(b));
   assert.equal(p.equalExcludingAsOf,equal);pairChecks++;
   pairs.push({movingTimeExpectedEqual:equal,actualPairedEqual:p.equalExcludingAsOf,baselineAsOf:a.asOf,candidateAsOf:b.asOf});
  }
  outputs.push({route:series.route,days:series.days,countsReconciled:true,comparisonFlagsMatched:true,pairs});
 }
 console.log(JSON.stringify({synthetic:true,countChecks,pairChecks,reference:"pinned pre-optimization actual baseline reader, evaluated separately at each HTTP response's own asOf",originalFileSha256:createHash("sha256").update(fs.readFileSync(inputArg)).digest("hex"),outputs},null,2));
}finally{db.close();}
