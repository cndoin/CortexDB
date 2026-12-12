import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { MemoryService } from "../src/storage/service.js";
import { evaluateEvidence, summarizeEvidence, type EvidenceTrial } from "../src/benchmark/evidence-retrieval.js";

// Temporal holdout. The query contains only a later change subject. Its paths
// are withheld from all retrievers and used exclusively to label past work.
const [output, revision = "cc9c51edec9b65fe33aa5861ccb3856e94f7a243"] = process.argv.slice(2);
if (!output || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Expected output.json and optional full commit hash");
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
if (git("rev-parse", "--is-shallow-repository").trim() !== "false") throw new Error("Use a complete checkout");
const log = git("log", "--first-parent", "--no-merges", "--reverse", "--format=%x1e%H%x00%s%x00",
  "--name-only", "-z", revision, "--", "src", "app", "sdk");
const changes = log.split("\x1e").filter(Boolean).map(block => {
  const [id, subject, ...paths] = block.split("\0");
  const files = paths.map(p => p.replace(/^\n/, "")).filter(p => /\.(tsx?|py)$/.test(p));
  return { id, subject, files };
}).filter(c => c.files.length > 0 && c.files.length <= 10 && c.subject.trim());
if (changes.length < 2) throw new Error("Insufficient implementation history");
const now = Date.parse("2026-06-01T00:00:00Z");
const at = new Date(now).toISOString();
const db = new MemoryService({ dbPath: ":memory:", config: { now, trace: false } });
const trials: EvidenceTrial[] = [];
const latest = new Map<string, string>();
let queries = 0;
try {
  for (const change of changes) {
    const expected = new Set(change.files.flatMap(file => latest.get(file) ?? []));
    if (expected.size && latest.size >= 10) {
      trials.push(...await evaluateEvidence(db, {
        id: change.id, type: "prior-change", text: change.subject, expected, answerable: true,
      }, { now, prepareMs: 0, topK: 10, evidenceId: key => key }));
      queries++;
    }
    db.bulkLoad([{ id: change.id, content: change.subject, valid_from: at, recorded_at: at }]);
    for (const file of change.files) latest.set(file, change.id);
  }
  if (!queries || trials.some(t => t.ranked_ids.includes(t.question_id))) throw new Error("Invalid replay");
  const summary = summarizeEvidence(trials);
  writeFileSync(output, JSON.stringify({ revision, changes: changes.length, queries, summary, trials }, null, 2));
  console.log(changes.length, queries, JSON.stringify(summary));
} finally {
  db.close();
}
