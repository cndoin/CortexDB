import { createReadStream, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence, summarizeEvidence, type EvidenceTrial } from "../src/benchmark/evidence-retrieval.js";

interface Chat {
  key: string;
  sha256: string;
  rows: { id: string; content: string; session_id: string }[];
  questions: { id: string; type: string; text: string; ambiguous: boolean; expected: string[] }[];
}
const [input, output] = process.argv.slice(2);
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const trials: EvidenceTrial[] = [];
const ambiguous: string[] = [];
const seen = new Set<string>();
let sha256 = "";
for await (const line of createInterface({ input: createReadStream(input), crlfDelay: Infinity })) {
  const chat: Chat = JSON.parse(line);
  if (seen.has(chat.key) || (sha256 && sha256 !== chat.sha256)) throw new Error("Mixed or repeated chats");
  sha256 = chat.sha256;
  seen.add(chat.key);
  const start = performance.now();
  const service = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
  try {
    service.bulkLoad(chat.rows.map(row => ({ ...row, valid_from: at, recorded_at: at })));
    void service.indexed;
    const prepareMs = performance.now() - start;
    for (const q of chat.questions) {
      if (q.ambiguous) ambiguous.push(q.id);
      trials.push(...await evaluateEvidence(service, {
        ...q, expected: new Set(q.ambiguous ? [] : q.expected), answerable: q.type !== "abstention",
      }, { now, topK: 10, prepareMs, evidenceId: key => key }));
    }
    console.error(seen.size, chat.key, chat.rows.length, trials.length / 3);
  } finally {
    service.close();
  }
}
if (seen.size !== 35) throw new Error("Incomplete BEAM 1M split");
const summary = summarizeEvidence(trials);
writeFileSync(output, JSON.stringify({ sha256, chats: seen.size, ambiguous, summary, trials }, null, 2));
