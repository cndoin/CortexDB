/**
 * THE PRECISION CHECK.
 *
 * Raising guardrail recall is easy: lower the gate, fuse more aggressively, and recall goes
 * up because unrelated rules get pulled into answers. That is the failure mode the whole
 * design exists to avoid, and it is invisible in a recall number.
 *
 * This measures the two things that would reveal it:
 *
 *   1. FALSE-POSITIVE HIJACK RATE -- on the 400 non-guardrail queries, how often does a
 *      guardrail rule appear in the top 10 at all? If fusion is leaking, this rises.
 *   2. FACTUAL RECALL DELTA -- does enabling fusion change recall on queries that have
 *      nothing to do with rules? It must not, because for those the gate should be closed.
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import { indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { querySpecificity, SPECIFICITY_GATE } from "../src/engine/rrf.js";

const corpus = generateCorpus({ noiseRecords: 2000 });
const service = new MemoryService({ dbPath: ":memory:" });

const indexById = new Map<number, string>();
const rows = corpus.facts.map((fact, i) => {
  const id = `mem_${String(i).padStart(6, "0")}`;
  indexById.set(i, id);
  return {
    id,
    content: fact.content,
    source: (fact.is_guardrail ? "USER_STATED" : "AI_INFERRED") as
      | "USER_STATED"
      | "AI_INFERRED",
    is_guardrail: fact.is_guardrail,
    session_id: fact.session,
    topic: fact.topic,
    valid_from: new Date(fact.at * 1000).toISOString(),
  };
});
service.bulkLoad(rows);

const idOf = (i: number): string => indexById.get(i)!;

const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
corpus.facts.forEach((fact, index) => {
  if (!fact.chain_id) return;
  const list = chainMembers.get(fact.chain_id) ?? [];
  list.push({ index, stage: fact.chain_stage, id: idOf(index) });
  chainMembers.set(fact.chain_id, list);
});
const invalidations: { id: string; at: string }[] = [];
for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    invalidations.push({
      id: indexById.get(members[i].index)!,
      at: new Date((corpus.facts[members[i].index].at + 1800) * 1000).toISOString(),
    });
  }
}
service.bulkInvalidate(invalidations);

// Create the graph edges, exactly as the runner does. Omitting this was a real measuring
// error: without edges, every system falls back to a lexical ranking and the diagnostic
// reported 73.3% for a configuration whose actual score is 65.0%.
const linksToCreate: { from: string; to: string; kind: "REPLACED_BY" }[] = [];
for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    linksToCreate.push({
      from: members[i].id,
      to: members[i + 1].id,
      kind: "REPLACED_BY",
    });
  }
}

const allLinks = [
  ...linksToCreate,
  ...corpus.links
    .map((link) => {
      const from = indexById.get(link.from);
      const to = indexById.get(link.to);
      if (!from || !to) return null;
      return { from, to, kind: link.kind };
    })
    .filter((link): link is { from: string; to: string; kind: "REPLACED_BY" } => link !== null),
];

service.bulkLink(allLinks);
console.log(`edges created: ${allLinks.length}`);

const nodes = (service.store.allNodes(true) as Record<string, unknown>[]).map((row) => ({
  id: String(row.id),
  content: String(row.content),
  valid_from: String(row.valid_from),
  invalidated_at: row.invalidated_at === null ? null : String(row.invalidated_at),
  source_authority: String(row.source_authority) as never,
  alpha: Number(row.alpha),
  last_activated_at: String(row.last_activated_at),
  activation_count: Number(row.activation_count),
  is_guardrail: Number(row.is_guardrail) === 1,
  session_id: String(row.session_id),
  topic: String(row.topic),
  validation_count: Number(row.validation_count),
  created_commit: Number(row.created_commit),
}));

const edges = (service.store.allEdges() as Record<string, unknown>[]).map((row) => ({
  id: Number(row.id),
  from_id: String(row.from_id),
  to_id: String(row.to_id),
  kind: String(row.kind) as never,
  weight: Number(row.weight),
  coactivation_count: Number(row.coactivation_count),
}));

const indices = indexCorpus(nodes, edges);
const guardrailIds = new Set(
  [...indices.nodes.values()].filter((n) => n.is_guardrail).map((n) => n.id)
);

const nonGuardrail = corpus.queries.filter(
  (q) => q.kind !== "guardrail" && q.kind !== "noise"
);

console.log(`non-guardrail queries: ${nonGuardrail.length}`);

let hijackOn = 0;
let hijackOff = 0;
let recallOn = 0;
let recallOff = 0;
const hijackExamples: { text: string; spec: number; rule: string }[] = [];

function recallAt10(hits: string[], relevant: string[]): number {
  const top = new Set(hits.slice(0, 10));
  let found = 0;
  for (const id of relevant) if (top.has(id)) found++;
  return relevant.length === 0 ? 0 : found / relevant.length;
}

for (const query of nonGuardrail) {
  const off = retrieve(indices, query.text, {
    config: { topK: 10 } as never,
    fuseGuardrails: false,
  });
  const on = retrieve(indices, query.text, {
    config: { topK: 10 } as never,
    fuseGuardrails: true,
  });

  const relevantIds = query.relevant.map((i) => indexById.get(i)!).filter(Boolean);

  recallOff += recallAt10(off.ranked.map((e) => e.node.id), relevantIds);
  recallOn += recallAt10(on.ranked.map((e) => e.node.id), relevantIds);

  // A HIJACK is a rule taking the TOP rank for a question that was not about rules.
  // "A rule appears somewhere in the top 10" is not a hijack -- with 20 rules among
  // thousands of nodes, and rules written in the same vocabulary as the corpus, occasional
  // presence is expected and harmless. Displacing the answer is what breaks trust.
  const hasRuleOff = off.ranked.length > 0 && guardrailIds.has(off.ranked[0].node.id);
  const hasRuleOn = on.ranked.length > 0 && guardrailIds.has(on.ranked[0].node.id);

  if (hasRuleOff) hijackOff++;
  if (hasRuleOn) hijackOn++;

  if (hasRuleOn && !hasRuleOff && hijackExamples.length < 8) {
    const rule = on.ranked[0];
    hijackExamples.push({
      text: query.text,
      spec: querySpecificity(query.text).score,
      rule: rule.node.content.slice(0, 60),
    });
  }
}

const n = nonGuardrail.length;

console.log("");
console.log(`FALSE-POSITIVE GUARDRAIL HIJACK RATE (on non-guardrail queries):`);
console.log(`  fusion OFF: ${hijackOff}/${n} = ${((hijackOff / n) * 100).toFixed(2)}%`);
console.log(`  fusion ON:  ${hijackOn}/${n} = ${((hijackOn / n) * 100).toFixed(2)}%`);
console.log("");
console.log(`FACTUAL RECALL@10:`);
console.log(`  fusion OFF: ${((recallOff / n) * 100).toFixed(2)}%`);
console.log(`  fusion ON:  ${((recallOn / n) * 100).toFixed(2)}%`);
console.log(`  delta:      ${(((recallOn - recallOff) / n) * 100).toFixed(2)} points`);

console.log("");
console.log(`gate: ${SPECIFICITY_GATE}`);

if (hijackExamples.length > 0) {
  console.log("");
  console.log(`NEW hijacks introduced by fusion (${hijackExamples.length} shown):`);
  for (const example of hijackExamples) {
    console.log(`  spec=${example.spec.toFixed(3)}  "${example.text.slice(0, 60)}"`);
    console.log(`      rule: ${example.rule}`);
  }
}
