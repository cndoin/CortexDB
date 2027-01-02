/** Local, synthetic UI measurements. Run with node --import tsx.
 * Up to 3000 rows use normal writes. Larger samples insert only node fields
 * (metadata scan test, not a production write or retrieval benchmark). */
import {MemoryService} from "../src/storage/service.js";
import {runStudio} from "../app/lib/studio-library.js";
import {GET} from "../app/api/memories/route.js";
import assert from "node:assert/strict";

async function main(){
  const g=globalThis as typeof globalThis&{__cortexService?:MemoryService};
  const s=new MemoryService({dbPath:":memory:",fullTextIndex:false});
  const prior=g.__cortexService;
  g.__cortexService=s;
  const metrics=[];
  try{
    const text=(i:number)=>("记录"+String(i).padStart(4,"0")+"项目计划与实施进度".repeat(20)).slice(0,120);
    let last=0;
    const large=process.argv.includes("--large");
    for(const n of [100,1000,3000,...(large?[10000,100000,1000000]:[])]){
      if(n<=3000){
        for(let i=last+1;i<=n;i++)s.upsert({content:text(i),source:"USER_STATED",session_id:"fixture-"+(i%20)});
      }else{
        const stamp="2026-01-01T00:00:00.000Z";
        const insert=s.store.db.prepare("INSERT INTO memory_nodes (id,content,session_id,valid_from,recorded_at,last_activated_at) VALUES(?,?,?,?,?,?)");
        s.store.db.transaction(()=>{for(let i=last+1;i<=n;i++)insert.run("node-"+i,text(i),"fixture-"+i%20,stamp,stamp,stamp);})();
      }
      last=n;
      const views:Record<string,{bytes:number;rows:number;ms:number}>={};
      for(const name of n<=3000?["full","preview","timeline","threads"]:["preview","timeline","threads"]){
        const begin=performance.now();
        const raw=name==="threads"?JSON.stringify(runStudio(s,{action:"list"})):
          await (await GET(new Request("http://127.0.0.1/api/memories",{headers:name==="full"?{}:{"X-Cortex-Inventory":name}}))).text();
        const ms=+(performance.now()-begin).toFixed(2);
        const data=JSON.parse(raw);
        const rows=(data.nodes??data.threads).length;
        if(name!=="threads")assert.equal(data.stats.nodes,n);
        assert.equal(rows,name==="preview"?1:name==="timeline"?50:name==="threads"?20:n);
        views[name]={bytes:Buffer.byteLength(raw),rows,ms};
      }
      metrics.push({n,views});
      console.log(JSON.stringify({n,views}));
    }
    return metrics;
  }finally{s.close();g.__cortexService=prior;}
}
void main();
