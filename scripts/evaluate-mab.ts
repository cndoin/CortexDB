import { readFileSync, writeFileSync } from "node:fs";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence } from "../src/benchmark/evidence-retrieval.js";

type Group = { labels?: string[] | null; source: string; documents: string[];
  queries: { id: string; question: string; answers: string[] }[] };
const [input, output] = process.argv.slice(2);
const { sha256, groups }: { sha256: string | Record<string, string>; groups: Group[] } = JSON.parse(readFileSync(input, "utf8"));
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const trials = [];
const summary = [];
for (const { source, documents, queries, labels } of groups) {
  const db = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
  try {
    console.error(source, documents.length);
    db.bulkLoad(documents.map((content, i) => ({ id: String(i), content, valid_from: at, recorded_at: at })));
    const normalized = documents.map(doc => " " + normalize(doc) + " ");
    for (const { id, question, answers } of queries) {
      const refs = answers.map(normalize).filter(a => a && a !== "yes" && a !== "no");
      const outcomes = await evaluateEvidence(db, {
        id, type: source, text: question, expected: new Set(), answerable: true,
      }, { now, topK: 10, prepareMs: 0, evidenceId: key => key });
      for (const row of outcomes) {
        const rank = refs.length ? 1 + row.ranked_ids.findIndex(key =>
          labels ? refs.includes(labels[Number(key)]) : refs.some(ref => normalized[Number(key)].includes(" " + ref + " "))) : null;
        trials.push({ id, source, mode: row.mode, rank, ids: row.ranked_ids, ms: row.latency_ms });
      }
    }
    for (const mode of ["bm25", "blended", "routed"]) {
      const rows = trials.filter(row => row.source === source && row.mode === mode && row.rank !== null);
      summary.push({ source, mode, documents: documents.length, scored: rows.length,
        excluded: queries.length - rows.length, hits_at_1: rows.filter(row => row.rank === 1).length, hits_at_10: rows.filter(row => row.rank).length });
    }
  } finally {
    db.close();
  }
}
writeFileSync(output, JSON.stringify({ sha256, summary, trials }, null, 2));
console.table(summary);
