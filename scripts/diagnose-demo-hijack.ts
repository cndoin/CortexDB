/**
 * Why does a guardrail outrank the answer on the DEMO corpus but not on the benchmark?
 *
 * The screenshot shows "Where does the events bucket store things?" answered with
 * "Never run a schema migration without taking a verified backup first." at rank 1.
 * The benchmark reports a 0.00% hijack rate over 450 factual queries.
 *
 * Either the benchmark measures something narrower than it claims, or the demo corpus is a
 * distribution where this simply happens. Those are different findings and the only way to
 * tell them apart is to look at the numbers.
 */
import { MemoryService } from "../src/storage/service.js";

const dbPath = process.argv[2];
if (dbPath === undefined) {
  console.error("usage: tsx scripts/diagnose-demo-hijack.ts <db-path>");
  process.exit(1);
}

const service = new MemoryService({ dbPath });
const stats = service.stats();
console.log(`corpus: ${stats.nodes} nodes, ${stats.live} live, ${stats.edges} edges`);

const queries = [
  "Where does the events bucket store things?",
  "What is the billing timeout?",
  "Why did checkout get slow?",
  "How do we deploy on a Friday?",
];

for (const query of queries) {
  const trace = service.query(query, { topK: 6 });
  console.log(`\nquery: ${query}`);


  for (const [index, item] of trace.ranked.slice(0, 5).entries()) {
    const flag = item.node.is_guardrail ? "GUARDRAIL" : "         ";
    console.log(
      `  ${index + 1}. ${item.score.toFixed(5)} ${flag}  ${item.node.content.slice(0, 66)}`
    );
  }
}

service.close();
