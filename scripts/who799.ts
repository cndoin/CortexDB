import { generateCorpus } from "../src/benchmark/corpus.js";

const c = generateCorpus({ noiseRecords: 0 });
console.log(`facts: ${c.facts.length}`);
for (const i of [799, 15, 407, 0, 3]) {
  const f = c.facts[i];
  if (!f) {
    console.log(`mem_${String(i).padStart(6, "0")}  (out of range)`);
    continue;
  }
  console.log(`mem_${String(i).padStart(6, "0")}  topic=${f.topic}`);
  console.log(`   ${f.content}`);
  console.log(`   chain=${f.chain_id} stage=${f.chain_stage} at=${new Date(f.at * 1000).toISOString()}`);
}
