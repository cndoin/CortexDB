/**
 * Measure the actual vector components instead of guessing at weights.
 */
import { buildTermCounts, cosine, IdfTable, weigh } from "../src/engine/text.js";
import { generateCorpus } from "../src/benchmark/corpus.js";

const corpus = generateCorpus({ noiseRecords: 0 });
const docs = corpus.facts.map((f) => f.content);

const query = "What is the billing rate limit set to?";
const a = "The billing rate limit is set to five minutes after revision 3.";
const b = "The gateway rate limit is set to thirty seconds after revision 3.";

const idf = new IdfTable(docs);
const qv = weigh(buildTermCounts(query), idf);
const av = weigh(buildTermCounts(a), idf);
const bv = weigh(buildTermCounts(b), idf);

console.log(`cosine(q, billing) = ${cosine(qv, av).toFixed(6)}`);
console.log(`cosine(q, gateway) = ${cosine(qv, bv).toFixed(6)}`);

function overlap(label: string, left: typeof qv, right: typeof av) {
  const [small, large] = left.terms.size <= right.terms.size ? [left.terms, right.terms] : [right.terms, left.terms];
  const shared: [string, number, number][] = [];
  let dot = 0;
  for (const [term, value] of small) {
    const other = large.get(term);
    if (other !== undefined) {
      dot += value * other;
      shared.push([term, value, other]);
    }
  }
  shared.sort((x, y) => y[1] * y[2] - x[1] * x[2]);
  console.log(`\n${label}  dot=${dot.toFixed(6)}  |q|=${left.norm.toFixed(4)} |d|=${right.norm.toFixed(4)}`);
  console.log("  top contributions:");
  for (const [term, l, r] of shared.slice(0, 12)) {
    console.log(`    ${term.padEnd(22)} ${l.toFixed(4)} * ${r.toFixed(4)} = ${(l * r).toFixed(6)}  idf=${idf.idf(term).toFixed(3)}`);
  }
}

overlap("q vs BILLING", qv, av);
overlap("q vs GATEWAY", qv, bv);

console.log("\nidf of the discriminating words:");
for (const word of ["billing", "gateway", "rate", "limit", "set"]) {
  console.log(`  w:${word.padEnd(10)} idf=${idf.idf(`w:${word}`).toFixed(4)}`);
}
