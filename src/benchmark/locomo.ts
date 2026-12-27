import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { searchApproximate } from "../engine/dense-index.js";
import { cosineSimilarity, type Embedder, type EmbeddingVector } from "../engine/embedder.js";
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
  answer?: string | number;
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

export function corpus(sample: Conversation) {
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

export function loadLoCoMo(file: string) {
  if (statSync(file).size > 64 * 1024 * 1024) throw new Error("Expected the public LoCoMo JSON file (maximum 64 MiB).");
  const data = readFileSync(file);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const parsed: unknown = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(parsed) || !parsed.length) throw new Error("Expected a LoCoMo JSON array.");
  const samples = parsed.map(validateSample);
  const sampleIds = new Set<string>();
  for (const sample of samples) {
    if (sampleIds.has(sample.sample_id)) {
      throw new Error(`Duplicate LoCoMo sample ID: ${sample.sample_id}`);
    }
    sampleIds.add(sample.sample_id);
  }
  return { sha256, samples };
}

export async function compareLoCoMoIndexes(options: { file: string; topK: number; limit?: number; embedder: Embedder }) {
  const { sha256, samples } = loadLoCoMo(options.file);
  const rows = samples.flatMap((sample) => corpus(sample).rows.map((row) => ({
    ...row, id: JSON.stringify([sample.sample_id, row.id]),
    session_id: JSON.stringify([sample.sample_id, row.session_id]),
  })));
  const questions = samples.flatMap((sample) => sample.qa);
  const count = Math.min(questions.length, options.limit ?? 60);
  if (!count) throw new Error("Expected LoCoMo queries.");
  const sampled = Array.from({ length: count }, (_, i) => questions[Math.floor((i + 0.5) * questions.length / count)].question);
  const sessions = [...new Set(rows.map((row) => row.session_id))];
  const texts = [...rows.map((row) => row.content), ...sampled];
  const encoded: EmbeddingVector[] = [];
  const encodeStart = performance.now();
  for (let start = 0; start < texts.length; start += 64) {
    const batch = texts.slice(start, start + 64);
    const vectors = await options.embedder.embed(batch);
    if (vectors.length !== batch.length || vectors.some((vector) => vector.length !== options.embedder.dimensions)) {
      throw new Error("Incomplete or invalid dense vectors.");
    }
    encoded.push(...vectors);
  }
  const encodeMs = performance.now() - encodeStart;
  const vectors = new Map(rows.map((row, i) => [row.id, encoded[i]]));
  const sessionById = new Map(rows.map(({ id, session_id }) => [id, session_id]));
  const trials = [];
  for (const mode of ["ivf", "ivf-pq", "hnsw"] as const) {
    for (const scope of ["all", "session"] as const) {
      for (let i = 0; i < count; i++) {
        const query = encoded[rows.length + i];
        const session = sessions[Math.floor((i + 0.5) * sessions.length / count)];
        const eligible = (id: string) => scope === "all" || sessionById.get(id) === session;
        const rank = (a: { id: string; score: number }, b: { id: string; score: number }) =>
          b.score - a.score || a.id.localeCompare(b.id);
        const started = performance.now();
        const exact = [...vectors].filter(([id]) => eligible(id))
          .map(([id, vector]) => ({ id, score: cosineSimilarity(query, vector) })).sort(rank).slice(0, options.topK);
        const exactMs = performance.now() - started;
        const indexStart = performance.now();
        const approximate = searchApproximate(mode, vectors, query, eligible, options.topK);
        const approximationMs = performance.now() - indexStart;
        if (approximate?.some(({ id }) => !eligible(id))) throw new Error(`Index returned an out-of-scope hit: ${mode}`);
        const hits = approximate?.sort(rank).slice(0, options.topK) ?? exact;
        const exactIds = new Set(exact.map(({ id }) => id));
        trials.push({
          mode, scope, query_index: i, cold_index: scope === "all" && i === 0,
          exact_ms: exactMs, approximate_ms: approximationMs, exact_fallback: approximate === undefined,
          exact_neighbors: exactIds.size, matching_neighbors: hits.filter(({ id }) => exactIds.has(id)).length,
        });
      }
    }
  }
  return { dataset: "LoCoMo", sha256, documents: rows.length, sessions: sessions.length, queries: count,
    top_k: options.topK, dimensions: options.embedder.dimensions, embedding_model: options.embedder.model, encode_ms: encodeMs, trials };
}

export async function runLoCoMo(options: { file: string; topK: number; limit?: number; embedder?: Embedder }) {
  const { sha256, samples } = loadLoCoMo(options.file);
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
        const unknown = [...expected].filter((id) => !ids.has(id));
        if (unknown.length > 0) {
          throw new Error(`Unknown evidence turn for ${sample.sample_id}:${index + 1}: ${unknown.join(", ")}`);
        }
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
