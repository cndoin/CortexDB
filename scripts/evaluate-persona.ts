import { readFileSync, writeFileSync } from "node:fs";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence } from "../src/benchmark/evidence-retrieval.js";
import { buildTermCounts, cosine, weigh } from "../src/engine/text.js";

interface Group {
  messages: { role: string; content: string }[];
  queries: { id: string; type: string; text: string; end: number; options: string[]; target: number }[];
}
const [input, output] = process.argv.slice(2);
const { hashes, groups }: { hashes: Record<string, string>; groups: Group[] } =
  JSON.parse(readFileSync(input, "utf8"));
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const trials: {
  id: string; type: string; mode: string; end: number; target: number;
  prediction: number; correct: boolean; ranked_ids: string[];
}[] = [];
for (const [index, group] of groups.entries()) {
  const service = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
  try {
    let cursor = 0;
    for (const { id, type, text, end, options, target } of group.queries.sort((a, b) => a.end - b.end)) {
      if (cursor < end) {
        const rows = group.messages.slice(cursor, end).flatMap(({ role, content }, i) =>
          role === "user" && content.trim() ? [{ id: String(cursor + i), content, valid_from: at, recorded_at: at }] : []);
        if (rows.length) service.bulkLoad(rows);
        cursor = end;
      }
      const outcomes = await evaluateEvidence(service, {
        id, type, text, expected: new Set(), answerable: true,
      }, { now, prepareMs: 0, topK: 10, evidenceId: key => key });
      const vector = (s: string) => weigh(buildTermCounts(s), service.indexed.idf);
      const candidates = options.map(vector);
      for (const { mode, ranked_ids } of [{ mode: "query-only", ranked_ids: [] }, ...outcomes]) {
        if (ranked_ids.some(key => Number(key) >= end)) throw new Error("History prefix exceeded");
        const evidence = vector([text, ...ranked_ids.map(key => group.messages[Number(key)].content)].join(" "));
        const scores = candidates.map(option => cosine(evidence, option));
        const prediction = scores.indexOf(Math.max(...scores));
        trials.push({ id, type, mode, end, target, prediction, correct: prediction === target, ranked_ids });
      }
    }
  } finally {
    service.close();
  }
  if (index % 5 === 0) console.error(index + 1, groups.length);
}
const summary = ["query-only", "bm25", "blended", "routed"].map(mode => {
  const rows = trials.filter(row => row.mode === mode);
  return { mode, questions: rows.length, correct: rows.filter(row => row.correct).length };
});
writeFileSync(output, JSON.stringify({ hashes, summary, trials }, null, 2));
console.log(summary);
