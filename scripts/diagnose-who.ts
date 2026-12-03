/**
 * Diagnostic: who is mem_000799, and why does it outrank the correct chain head?
 */
import { generateCorpus } from "../src/benchmark/corpus.js";

const corpus = generateCorpus({ noiseRecords: 0 });

for (const index of [3, 799, 603, 43]) {
  const fact = corpus.facts[index];
  if (!fact) {
    console.log(`${index}: (out of range, corpus has ${corpus.facts.length})`);
    continue;
  }
  console.log(`mem_${String(index).padStart(6, "0")}`);
  console.log(`  content: ${fact.content}`);
  console.log(`  topic:   ${fact.topic}  chain: ${fact.chain_id} stage ${fact.chain_stage}  guardrail: ${fact.is_guardrail}`);
  console.log(`  at:      ${new Date(fact.at * 1000).toISOString()}`);
  console.log("");
}

// Where does the query land?
const query = "What is the billing log level set to?";
console.log(`corpus total facts: ${corpus.facts.length}`);
console.log(`query: ${query}`);
