/** Optional independent index-level probe, not a neural-quality, timing or product-ranking benchmark. */
import { createRequire } from 'node:module';
import {searchApproximate} from '../src/engine/dense-index.js';
import {cosineSimilarity,normalizeVector} from '../src/engine/embedder.js';
import {HNSW_EXACT_MAX} from '../src/engine/hnsw-index.js';
const dimensions=48, k=10;
let installed=true;try{createRequire(import.meta.url)('usearch');}catch{installed=false;}
function generate(i:number,offset:number) {
  let state=(Math.imul(i+1,2654435761)^offset^0xab3de213)>>>0;
  const values=Float32Array.from({length:dimensions},()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return ((state>>>0)/4294967296)*2-1;});
  return normalizeVector(values);
}
const result:unknown[]=[];
const sort=(a:{id:string;score:number},b:{id:string;score:number})=>b.score-a.score||a.id.localeCompare(b.id);
for(const n of [511,512,513,768,1024]){
  // Three independent native graph constructions; deterministic vectors reused.
  for(let replica=0;replica<3;replica++){
    const vectors=new Map<string,Float32Array>(Array.from({length:n},(_,i)=>[`point-${i}`,generate(i,0x42afd)] as const));
    for(let q=0;q<4;q++){
      const query=generate(q+10000,0xc183ad7);
      for(const scope of ['all','even','sparse'] as const){
        const eligible=(id:string)=>scope==='all'||Number(id.slice(6))%(scope==='even'?2:127)===0;
        const exact=[...vectors].filter(([id])=>eligible(id)).map(([id,v])=>({id,score:cosineSimilarity(query,v)})).sort(sort).slice(0,k);
        const approx=searchApproximate('hnsw',vectors,query,eligible,k);
        const ranked=(approx??exact).sort(sort).slice(0,k);
        const misses=exact.filter(x=>!ranked.some(y=>y.id===x.id)).map(x=>x.id);
        const invalid=ranked.filter(x=>!eligible(x.id)||x.score!==cosineSimilarity(query,vectors.get(x.id)!)).map(x=>x.id);
        result.push({n,replica,q,scope,method:approx===undefined?'exact-fallback':'native',exactTop:exact.map(x=>x.id),returnedTop:ranked.map(x=>x.id),misses,invalid,recall:exact.length?(exact.length-misses.length)/exact.length:1});
      }
    }
  }
}
console.log(JSON.stringify({fixture:'deterministic unclustered 48-dimensional normalized vectors, independent query vectors; no language encoder',k,dimensions,exactCutoff:HNSW_EXACT_MAX,nativeInstalled:installed,results:result},null,2));
