/**
 * Which guardrail queries fail, and why? Classify each failure by cause so the fix targets
 * the actual problem rather than the loudest one.
 */
import { generateCorpus } from "../src/benchmark/corpus.js";
import { MemoryService } from "../src/storage/service.js";
import { indexCorpus, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { querySpecificity, SPECIFICITY_GATE } from "../src/engine/rrf.js";

const corpus = generateCorpus({ noiseRecords: 5000 });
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

// Invalidate the superseded chain stages, same as the runner.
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

// The corpus clock, same as the runner uses: the end of the generated timeline. Without
// this the decay term reads the real wall clock and every fact looks ancient, which makes
// seed weights uniform and the diagnosis meaningless.
const clock = Math.max(...corpus.facts.map((fact) => fact.at));
const config = { ...DEFAULT_CONFIG, now: clock, topK: 10 };

const indices = indexCorpus(nodes, edges);
const queries = corpus.queries.filter((q) => q.kind === "guardrail");

const gateFailures: { text: string; spec: number }[] = [];
const lexicalMisses: { text: string; rank: number; target: number; coverage: number; best: string }[] = [];
const fusionRegressions: { text: string; before: number; after: number }[] = [];
const passed = { count: 0 };

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (token.length >= 2) out.add(token);
  }
  return out;
}

for (const query of queries) {
  const targetId = indexById.get(query.relevant[0])!;
  const spec = querySpecificity(query.text);

  const off = retrieve(indices, query.text, {
    config: { ...DEFAULT_CONFIG, now: clock, topK: 10 },
    fuseGuardrails: false,
  });
  const on = retrieve(indices, query.text, {
    config: { ...DEFAULT_CONFIG, now: clock, topK: 10 },
    fuseGuardrails: true,
  });

  const rankOff = off.ranked.findIndex((e) => e.node.id === targetId);
  const rankOn = on.ranked.findIndex((e) => e.node.id === targetId);

  const hitOn = rankOn !== -1;

  if (hitOn) {
    passed.count++;
    if (rankOff === -1) {
      // Fusion actually recovered this one.
    }
    continue;
  }

  if (spec.score < SPECIFICITY_GATE) {
    gateFailures.push({ text: query.text, spec: spec.score });
    continue;
  }

  // Fusion ran (or would have) and still missed. Was the right rule even in the lexical list?
  const queryTokens = tokenize(query.text);
  let queryWeight = 0;
  for (const t of queryTokens) queryWeight += indices.idf.idf(t);

  const scored: { id: string; coverage: number }[] = [];
  for (const node of indices.nodes.values()) {
    if (!node.is_guardrail) continue;
    const ruleTokens = tokenize(node.content);
    let shared = 0;
    for (const t of queryTokens) if (ruleTokens.has(t)) shared += indices.idf.idf(t);
    scored.push({ id: node.id, coverage: queryWeight > 0 ? shared / queryWeight : 0 });
  }
  scored.sort((a, b) => b.coverage - a.coverage);

  const targetCov = scored.find((s) => s.id === targetId)?.coverage ?? 0;

  if (targetCov === 0) {
    lexicalMisses.push({
      text: query.text,
      rank: rankOn,
      target: query.relevant[0],
      coverage: 0,
      best: targetId,
    });
  } else {
    fusionRegressions.push({ text: query.text, before: rankOff, after: rankOn });
  }
}

console.log(`guardrail queries: ${queries.length}`);
console.log(`passed (R@10 hit):  ${passed.count}  (${((passed.count / queries.length) * 100).toFixed(1)}%)`);
console.log("");
console.log(`failures by cause:`);
console.log(`  gated out (specificity < ${SPECIFICITY_GATE}): ${gateFailures.length}`);
for (const f of gateFailures) console.log(`      ${f.spec.toFixed(3)}  ${f.text}`);
console.log("");
console.log(`  zero lexical overlap with the correct rule: ${lexicalMisses.length}`);
for (const f of lexicalMisses) console.log(`      ${f.text}`);
console.log("");
console.log(`  overlapped but fusion still missed: ${fusionRegressions.length}`);
for (const f of fusionRegressions) console.log(`      off=${f.before} on=${f.after}  ${f.text}`);
