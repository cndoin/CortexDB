/**
 * Is the benchmark's 0.00% hijack rate a general claim, or a claim about one distribution?
 *
 * FINDING that prompted this: on the 14-fact demonstration corpus (app/lib/service.ts),
 * "Where does the events bucket store things?" ranks the guardrail
 * "Never run a schema migration without taking a verified backup first." at #1, above the
 * correct answer at #2. By this repository's own definition -- a rule taking the top rank on
 * a non-guardrail query -- that IS a false-positive hijack. Yet the benchmark reports 0.00%.
 *
 * Both can be true, but only if the 450 factual benchmark queries are a distribution where it
 * does not happen. That is testable, and this measures it against the SAME corpus the
 * benchmark uses, loaded through the SAME service calls -- a hand-built index would let the
 * harness explain away a real result.
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "cortexdb-hijack-"));
const dbPath = join(dir, "memory.db");

const corpus = generateCorpus({ noiseRecords: 5000 });
const service = new MemoryService({ dbPath });

const indexById = new Map<number, string>();

const rows = corpus.facts.map((fact, index) => {
  const id = `mem_${index}`;
  indexById.set(index, id);
  return {
    id,
    content: fact.content,
    source: "AI_INFERRED" as const,
    is_guardrail: fact.is_guardrail === true,
    valid_from: new Date(fact.at * 1000).toISOString(),
    topic: fact.topic ?? "",
  };
});

service.bulkLoad(rows);

// Chain stages: the older stage stops being true when the newer one is asserted.
const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
corpus.facts.forEach((fact, index) => {
  if (!fact.chain_id) return;
  const list = chainMembers.get(fact.chain_id) ?? [];
  list.push({ index, stage: fact.chain_stage ?? 0, id: indexById.get(index)! });
  chainMembers.set(fact.chain_id, list);
});

const invalidations: { id: string; at: string }[] = [];
const replacedLinks: { from: string; to: string; kind: "REPLACED_BY" }[] = [];

for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    const current = members[i];
    const next = members[i + 1];
    invalidations.push({
      id: current.id,
      at: new Date((corpus.facts[current.index].at + 1800) * 1000).toISOString(),
    });
    replacedLinks.push({ from: current.id, to: next.id, kind: "REPLACED_BY" });
  }
}

service.bulkInvalidate(invalidations);

const causalLinks = corpus.links
  .map((link) => {
    const from = indexById.get(link.from);
    const to = indexById.get(link.to);
    if (!from || !to) return null;
    return { from, to, kind: link.kind };
  })
  .filter((link): link is { from: string; to: string; kind: "REPLACED_BY" } => link !== null);

service.bulkLink([...replacedLinks, ...causalLinks]);

const endOfTimeline = Math.max(...corpus.facts.map((fact) => fact.at));
const nowMs = endOfTimeline * 1000;

console.log(`corpus: ${rows.length} nodes, ${replacedLinks.length + causalLinks.length} links`);
console.log(`guardrails: ${rows.filter((row) => row.is_guardrail).length}`);

const factualQuestions = [
  "Where does the events bucket store things?",
  "What is the billing timeout?",
  "Why did checkout get slow?",
  "Where are compliance records written?",
  "What is the rate limit on the billing endpoint?",
  "Which service owns the ledger writer?",
  "How is the search shard rebalancer scheduled?",
  "What prefix does the audit stream use?",
  "When does the reporting job run?",
  "What does the mobile client use for design tokens?",
];

let hijacks = 0;

for (const query of factualQuestions) {
  const trace = service.query(query, { topK: 5, now: nowMs });
  const top = trace.ranked[0];

  if (top === undefined) {
    console.log(`\n"${query}"\n  (no results)`);
    continue;
  }

  const isHijack = top.node.is_guardrail === true;
  if (isHijack) hijacks++;

  console.log(
    `\n"${query}"\n  #1 ${isHijack ? "[GUARDRAIL] " : ""}${top.node.content.slice(0, 70)}`
  );

  if (isHijack) {
    const firstFact = trace.ranked.findIndex((entry) => entry.node.is_guardrail !== true);
    console.log(`     best non-guardrail fact at rank ${firstFact + 1}`);
  }
}

console.log(
  `\nhijacks on these ${factualQuestions.length} questions: ${hijacks} ` +
    `(${((hijacks / factualQuestions.length) * 100).toFixed(1)}%)`
);

if (hijacks > 0) {
  console.log(
    "\nCONCLUSION: the benchmark's 0.00% holds for its own query set, not universally.\n" +
      "The README has to scope that number, and this script is the evidence for the wording."
  );
} else {
  console.log(
    "\nCONCLUSION: no hijack on the full corpus. The demo corpus is an outlier, most likely\n" +
      "because 14 facts give a rule far fewer competitors than 6,820 do."
  );
}

service.close();
rmSync(dir, { recursive: true, force: true });
