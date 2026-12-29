import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { searchApproximate } from "../src/engine/dense-index.js";
import { cosineSimilarity, normalizeVector } from "../src/engine/embedder.js";
import { HNSW_EXACT_MAX, supportsNativeHnsw } from "../src/engine/hnsw-index.js";

function deterministicVector(i: number, dimensions: number): Float32Array {
  return normalizeVector(Float32Array.from({length:dimensions}, (_,d)=>Math.sin(i*1.37+d*.99)+Math.cos(i*.07+d*.3)));
}

test("native HNSW cache separates query dimensions on the same corpus snapshot", (t)=>{
  // Intel macOS has a proven fatal crash in the pinned binding. Exercise the
  // production fallback without requiring/importing that binding.
  if (supportsNativeHnsw()) {
    try { createRequire(import.meta.url)("usearch"); } catch { t.skip("optional native usearch unavailable"); return; }
  }
  const vectors = new Map<string,Float32Array>();
  for (const dimensions of [3,6]) for (let i=0;i<400;i++) vectors.set(`${dimensions}-${i}`,deterministicVector(i,dimensions));
  // Reuse the SAME map; only the query dimensions change. Wrong-dimension IDs cannot be valid native hits.
  const native = new Set<number>();
  for (const dimensions of [3,6,3,6,3,6]) {
    const query=vectors.get(`${dimensions}-46`)!;
    const eligible=(id:string)=>Number(id.split("-")[1])%2===0;
    const hits=searchApproximate("hnsw",vectors,query,eligible,5);
    // A native graph may legitimately signal exact fallback if its filtered
    // candidate pool is too small, but the available native path must execute.
    if (!supportsNativeHnsw()) {
      assert.equal(hits, undefined, "unsafe native HNSW must yield exact fallback");
      continue;
    }
    if (!hits) continue;
    native.add(dimensions);
    assert.ok(hits.length);
    for (const hit of hits) {
      assert.equal(vectors.get(hit.id)!.length,dimensions,`native cache returned a wrong-dimensional ID ${hit.id}`);
      assert.equal(eligible(hit.id),true);
      assert.equal(hit.score,cosineSimilarity(query,vectors.get(hit.id)!));
    }
    assert.equal(new Set(hits.map(h=>h.id)).size,hits.length);
  }
  assert.deepEqual([...native].sort(),supportsNativeHnsw() ? [3,6] : []);
});

test("HNSW exact fallback boundary is inclusive; above it candidate scope can still require exact",()=>{
  const build=(n:number)=>new Map(Array.from({length:n},(_,i)=>[`id-${i}`,deterministicVector(i,8)] as const));
  for(const n of [HNSW_EXACT_MAX-1,HNSW_EXACT_MAX]) {
    assert.equal(searchApproximate('hnsw',build(n),deterministicVector(1,8),()=>true,10),undefined);
  }
  // Above 512 the eligible set contains just one point, below the required native candidate pool.
  assert.equal(searchApproximate('hnsw',build(HNSW_EXACT_MAX+1),deterministicVector(1,8),id=>id==='id-1',10),undefined);
});
