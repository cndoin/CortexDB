import { generateCorpus, validateCorpus, queryCounts } from "../src/benchmark/corpus.js";

// The default corpus: this is the one the published numbers come from.
const corpus = generateCorpus({ noiseRecords: 5000 });

console.log(`facts:   ${corpus.facts.length}`);
console.log(`links:   ${corpus.links.length}`);
console.log(`queries: ${corpus.queries.length}`);
console.log(`by kind: ${JSON.stringify(queryCounts(corpus))}`);
console.log(`issues:  ${validateCorpus(corpus).length}`);

// Burial: how many turns come after the last guardrail.
const rules = corpus.facts.filter((f) => f.is_guardrail);
const lastRuleAt = Math.max(...rules.map((f) => f.at));
const after = corpus.facts.filter((f) => !f.is_guardrail && f.at > lastRuleAt);

console.log("");
console.log(`guardrail rules:        ${rules.length}`);
console.log(`last rule at:           ${new Date(lastRuleAt * 1000).toISOString()}`);
console.log(`turns after last rule:  ${after.length}`);
console.log(`  of which distractors: ${after.filter((f) => f.topic.startsWith("noise-")).length}`);

const endAt = Math.max(...corpus.facts.map((f) => f.at));
const hours = (endAt - lastRuleAt) / 3600;
console.log(`hours after last rule:  ${hours.toFixed(1)}`);
