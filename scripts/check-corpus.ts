import { generateCorpus, queryCounts } from "../src/benchmark/corpus.js";

const corpus = generateCorpus({ noiseRecords: 0 });

console.log(`facts:   ${corpus.facts.length}`);
console.log(`links:   ${corpus.links.length}`);
console.log(`queries: ${corpus.queries.length}`);
console.log(`by kind: ${JSON.stringify(queryCounts(corpus))}`);
