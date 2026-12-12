import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Embedder } from "../engine/embedder.js";
import { MemoryService } from "../storage/service.js";
import { evaluateEvidence, summarizeEvidence, type EvidenceTrial } from "./evidence-retrieval.js";

interface Turn {
  dia_id: string;
  text: string;
  speaker: string;
  blip_caption?: string;
}

interface Question {
  question: string;
  category: number;
  evidence?: string[];
}

interface Conversation {
  sample_id: string;
  qa: Question[];
  conversation: Record<string, unknown>;
}

function validateSample(value: unknown): Conversation {
  const row = value as Partial<Conversation> | null;
  if (!row || typeof row.sample_id !== "string" || !Array.isArray(row.qa) ||
      !row.conversation || typeof row.conversation !== "object" || Array.isArray(row.conversation) ||
      row.qa.some((q) => !q || typeof q.question !== "string" || !Number.isSafeInteger(q.category) ||
        (q.evidence !== undefined && (!Array.isArray(q.evidence) || q.evidence.some((id) => typeof id !== "string"))))) {
    throw new Error("Invalid LoCoMo sample.");
  }
  return row as Conversation;
}

function sessionTime(label: unknown) {
  if (typeof label !== "string") throw new Error("Invalid LoCoMo session time.");
  const match = /^(\d{1,2}):(\d{2})\s+([ap])m\s+on\s+(\d{1,2})\s+([A-Za-z]+),\s+(\d{4})$/i.exec(label);
  if (!match) throw new Error(`Invalid LoCoMo session time: ${label}`);
  const [, hours, minutes, meridiem, day, month, year] = match;
  const hour = Number(hours) % 12 + (meridiem.toLowerCase() === "p" ? 12 : 0);
  const parsed = Date.parse(`${day} ${month} ${year} ${hour}:${minutes}:00 UTC`);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid LoCoMo session time: ${label}`);
  return new Date(parsed).toISOString();
}

function corpus(sample: Conversation) {
  const ids = new Set<string>();
  const rows = Object.entries(sample.conversation).flatMap(([session, raw]) => {
    if (!/^session_\d+$/.test(session)) return [];
    const date = sessionTime(sample.conversation[`${session}_date_time`]);
    if (!Array.isArray(raw)) throw new Error(`Invalid turn list in ${sample.sample_id}/${session}.`);
    return raw.map((turn: Partial<Turn> | null) => {
      if (!turn || typeof turn.dia_id !== "string" || typeof turn.text !== "string" || typeof turn.speaker !== "string" ||
          (turn.blip_caption !== undefined && typeof turn.blip_caption !== "string") || ids.has(turn.dia_id)) {
        throw new Error(`Invalid or duplicate turn in ${sample.sample_id}/${session}.`);
      }
      ids.add(turn.dia_id);
      const caption = turn.blip_caption?.trim();
      return {
        id: turn.dia_id, session_id: session, valid_from: date,
        content: `${turn.speaker}: ${turn.text}${caption ? `\nImage caption: ${caption}` : ""}`,
      };
    });
  });
  if (!rows.length) throw new Error(`Empty conversation in ${sample.sample_id}.`);
  return { rows, ids, now: Math.max(...rows.map((row) => Date.parse(row.valid_from))) };
}

export async function runLoCoMo(options: { file: string; topK: number; limit?: number; embedder?: Embedder }) {
  if (statSync(options.file).size > 64 * 1024 * 1024) throw new Error("Expected the public LoCoMo JSON file (maximum 64 MiB).");
  const data = readFileSync(options.file);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const parsed: unknown = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(parsed) || !parsed.length) throw new Error("Expected a LoCoMo JSON array.");
  const samples = parsed.map(validateSample);
  const results: EvidenceTrial[] = [];
  let evaluated = 0;
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    if (evaluated >= limit) break;
    const { rows, ids, now } = corpus(sample);
    const service = new MemoryService({ dbPath: ":memory:", config: { trace: false } });
    try {
      const started = performance.now();
      service.bulkLoad(rows);
      service.refresh(now);
      if (options.embedder) await service.useEmbedder(options.embedder);
      const prepareMs = performance.now() - started;
      for (const [index, question] of sample.qa.entries()) {
        if (evaluated >= limit) break;
        const answerable = question.category !== 5;
        const expected = new Set(answerable ? (question.evidence ?? []).flatMap((label) => label.match(/\bD\d+:\d+\b/g) ?? []) : []);
        results.push(...await evaluateEvidence(service, {
          id: `${sample.sample_id}:${index + 1}`, type: String(question.category),
          text: question.question, answerable, expected,
        }, { topK: options.topK, now, prepareMs, evidenceId: (id) => ids.has(id) ? id : undefined }));
        evaluated++;
      }
    } finally {
      service.close();
    }
  }
  return {
    suite: "LoCoMo",
    granularity: "turn",
    dataset_sha256: sha256,
    questions_available: samples.reduce((count, sample) => count + sample.qa.length, 0),
    questions_evaluated: evaluated,
    top_k: options.topK,
    embedding_model: options.embedder?.model ?? null,
    summary: summarizeEvidence(results),
    results,
  };
}
