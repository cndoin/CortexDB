import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence, summarizeEvidence, type EvidenceTrial } from "../src/benchmark/evidence-retrieval.js";

interface Point { memory_content: string; original_memories: string[]; is_update: string }
interface Session {
  memory_points: Point[];
  questions?: { question: string; question_type: string; evidence: { memory_content: string }[] }[];
}
const [input, output] = process.argv.slice(2);
const data = readFileSync(input);
const sha256 = createHash("sha256").update(data).digest("hex");
if (sha256 !== "486fbc130a5c8781a2af27ffa508a1d7855245137aa449c193ac4d29c45634e7") {
  throw new Error("Expected HaluMem-Medium at cb04336");
}
const trials: EvidenceTrial[] = [];
let replacements = 0, unresolved = 0, inactiveEvidence = 0;
const stale: Record<string, number> = {};
for (const [person, line] of data.toString("utf8").trim().split(/\r?\n/).entries()) {
  const sessions: Session[] = JSON.parse(line).sessions;
  let now = Date.parse("2026-06-01T00:00:00Z");
  const service = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
  const active = new Map<string, string>();
  const latest = new Map<string, string>();
  const retired = new Set<string>();
  let serial = 0;
  try {
    for (const [index, session] of sessions.entries()) {
      for (const point of session.memory_points ?? []) {
        const content = point.memory_content;
        const originals = point.is_update === "True" ? [...new Set(point.original_memories)] : [];
        const replaces: string[] = [];
        for (const old of originals) {
          if (old === content) continue;
          const previous = active.get(old);
          if (!previous) { unresolved++; continue; }
          replaces.push(previous);
          active.delete(old);
          retired.add(previous);
        }
        if (!replaces.length && active.has(content)) continue;
        const id = "p" + serial++;
        const at = new Date(++now).toISOString();
        const result = service.upsert({ id, content, valid_from: at, recorded_at: at,
          memory_type: "SEMANTIC", replaces, source: "USER_STATED" });
        replacements += result.superseded.length;
        active.set(content, id);
        latest.set(content, id);
      }
      for (const [i, q] of (session.questions ?? []).entries()) {
        const expected = new Set(q.evidence.map(({ memory_content }) => {
          const id = latest.get(memory_content);
          if (!id) throw new Error("Evidence unavailable at query time");
          if (retired.has(id)) inactiveEvidence++;
          return id;
        }));
        const rows = await evaluateEvidence(service, {
          id: [person, index, i].join("-"), type: q.question_type, text: q.question,
          expected, answerable: q.question_type !== "Memory Boundary",
        }, { now, topK: 10, prepareMs: 0, evidenceId: key => key });
        for (const row of rows) {
          stale[row.mode] = (stale[row.mode] ?? 0) + Number(row.ranked_ids.some(id => retired.has(id)));
        }
        trials.push(...rows);
      }
    }
  } finally {
    service.close();
  }
  console.error(person + 1, trials.length / 3);
}
const summary = summarizeEvidence(trials);
writeFileSync(output, JSON.stringify({ sha256, replacements, unresolved, inactiveEvidence, stale, summary, trials }, null, 2));
console.log({ replacements, unresolved, inactiveEvidence, stale });
