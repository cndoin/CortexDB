/**
 * Trace where the mass actually goes, iteration by iteration, for the failing query.
 */
import { MemoryService } from "../src/storage/service.js";
import { buildSeedVector, buildTransitions, retrieve } from "../src/engine/tc-synppr.js";
import { DEFAULT_CONFIG } from "../src/engine/types.js";
import { generateCorpus } from "../src/benchmark/corpus.js";

const corpus = generateCorpus({ noiseRecords: 0 });
const service = new MemoryService({ dbPath: ":memory:" });

const ids: string[] = [];
const rows = corpus.facts.map((fact, i) => {
  const id = `mem_${String(i).padStart(6, "0")}`;
  ids.push(id);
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

const chainMembers = new Map<string, { index: number; stage: number; id: string }[]>();
corpus.facts.forEach((fact, index) => {
  if (!fact.chain_id) return;
  const list = chainMembers.get(fact.chain_id) ?? [];
  list.push({ index, stage: fact.chain_stage, id: ids[index] });
  chainMembers.set(fact.chain_id, list);
});

const invalidations: { id: string; at: string }[] = [];
const links: { from: string; to: string; kind: "REPLACED_BY" }[] = [];
for (const [, members] of chainMembers) {
  members.sort((a, b) => a.stage - b.stage);
  for (let i = 0; i + 1 < members.length; i++) {
    invalidations.push({
      id: members[i].id,
      at: new Date((corpus.facts[members[i].index].at + 1800) * 1000).toISOString(),
    });
    links.push({ from: members[i].id, to: members[i + 1].id, kind: "REPLACED_BY" });
  }
}
service.bulkInvalidate(invalidations);
service.bulkLink(links);

const clock = Math.max(...corpus.facts.map((f) => f.at)) * 1000;
service.refresh(clock);

const config = { ...DEFAULT_CONFIG, now: clock, topK: 10 };
const indexed = service.indexed;
const query = "What is the billing rate limit set to?";

const seed = buildSeedVector(indexed, query, config);
const plan = buildTransitions(indexed, config);

console.log(`query: ${query}`);
console.log(`seed entries: ${seed.size} of ${indexed.nodes.size} nodes`);
console.log(`seed total (should be 1.0): ${[...seed.values()].reduce((a,b)=>a+b,0).toFixed(6)}`);
console.log(`redirects: ${plan.redirects.size}, dangling: ${plan.dangling.size}`);

// How many nodes have outgoing edges at all?
let withOut = 0;
for (const [id, list] of plan.transitions) if (list.length > 0) withOut++;
console.log(`nodes with outgoing transitions: ${withOut}`);

// Simulate and watch the correct vs the intruder.
const nodeIds = [...indexed.nodes.keys()];
const index = new Map<string, number>();
nodeIds.forEach((id, i) => index.set(id, i));
const n = nodeIds.length;

const p = new Array<number>(n).fill(0);
for (const [id, v] of seed) p[index.get(id)!] = v;

const out: [number, number][][] = Array.from({ length: n }, () => []);
for (const [id, list] of plan.transitions) {
  const from = index.get(id)!;
  for (const [to, prob] of list) out[from].push([index.get(to)!, prob]);
}

const watch = ["mem_000015", "mem_000799"]; // correct, intruder
const watchIdx = watch.map((id) => index.get(id)!);

let rank = p.slice();
const d = config.damping;

console.log("\n iter | mass(000015) mass(000799) | total mass | residual");
for (let iter = 1; iter <= 6; iter++) {
  const next = new Array<number>(n).fill(0);
  let danglingMass = 0;
  for (let i = 0; i < n; i++) {
    const m = rank[i];
    if (m === 0) continue;
    const edges = out[i];
    if (edges.length === 0) { danglingMass += m; continue; }
    const spread = d * m;
    for (const [to, prob] of edges) next[to] += spread * prob;
  }
  for (let i = 0; i < n; i++) next[i] += (1 - d) * p[i];
  if (danglingMass > 0) for (let i = 0; i < n; i++) next[i] += d * danglingMass * p[i];

  let residual = 0, total = 0;
  for (let i = 0; i < n; i++) { residual += Math.abs(next[i]-rank[i]); total += next[i]; }
  rank = next;
  console.log(
    `${String(iter).padStart(5)} | ${rank[watchIdx[0]].toFixed(8)}  ${rank[watchIdx[1]].toFixed(8)} | ${total.toFixed(8)} | ${residual.toExponential(2)}`
  );
}

service.close();
