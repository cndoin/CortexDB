import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { embeddingKey, type Embedder, type EmbeddingVector } from "../engine/embedder.js";
import { MemoryService } from "../storage/service.js";
import { evaluateEvidence, summarizeEvidence, type EvidenceTrial } from "./evidence-retrieval.js";

interface Turn {
  role: string;
  content: string;
}

interface Question {
  question_id: string;
  question_type: string;
  question: string;
  question_date: string;
  haystack_session_ids: string[];
  haystack_dates: string[];
  haystack_sessions: Turn[][];
  answer_session_ids: string[];
}

function instant(value: string) {
  // The dataset uses local-looking dates with a weekday between date and time.
  const match = /^(\d{4})[/-](\d{2})[/-](\d{2})\s+(?:\([A-Za-z]{3}\)\s+)?(\d{2}:\d{2})(?::(\d{2}))?$/.exec(value);
  const normalized = match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5] ?? "00"}Z` : value;
  const time = Date.parse(normalized);
  if (!Number.isFinite(time)) throw new Error(`Invalid LongMemEval timestamp: ${value}`);
  return time;
}

function isQuestion(value: unknown): value is Question {
  const row = value as Partial<Question> | null;
  return row !== null && typeof row === "object"
    && typeof row.question_id === "string" && typeof row.question_type === "string"
    && typeof row.question === "string" && typeof row.question_date === "string"
    && Array.isArray(row.answer_session_ids) && row.answer_session_ids.every((id) => typeof id === "string")
    && Array.isArray(row.haystack_session_ids) && row.haystack_session_ids.every((id) => typeof id === "string")
    && Array.isArray(row.haystack_dates) && row.haystack_dates.every((date) => typeof date === "string")
    && Array.isArray(row.haystack_sessions) && row.haystack_sessions.every((session) => Array.isArray(session)
      && session.every((turn) => turn && typeof turn.role === "string" && typeof turn.content === "string"))
    && row.haystack_sessions.length === row.haystack_dates.length
    && row.haystack_sessions.length === row.haystack_session_ids.length;
}

function sessionEmbeddings(embedder: Embedder) {
  const cache = new Map<string, EmbeddingVector>();
  const stats = { hits: 0, computed: 0 };
  return {
    stats,
    async embed(texts: string[]) {
      const keys = texts.map((text) => embeddingKey(embedder.model, text));
      const misses = new Map<string, string>();
      const cached = keys.map((key, index) => {
        const prior = cache.get(key);
        if (prior) stats.hits++;
        else misses.set(key, texts[index]);
        return prior;
      });
      const vectors = misses.size ? await embedder.embed([...misses.values()]) : [];
      if (vectors.length !== misses.size) throw new Error("Incomplete session embeddings.");
      stats.computed += vectors.length;
      const fresh = new Map([...misses.keys()].map((key, index) => [key, vectors[index]]));
      for (const [key, vector] of fresh) {
        if (cache.size >= 32_768) cache.delete(cache.keys().next().value!);
        cache.set(key, vector);
      }
      return keys.map((key, index) => cached[index] ?? fresh.get(key)!);
    },
  };
}

async function evaluateQuestion(
  question: Question, k: number, embedder: Embedder | undefined, sessions: ReturnType<typeof sessionEmbeddings> | undefined,
) {
  const now = instant(question.question_date);
  if (new Set(question.haystack_session_ids).size !== question.haystack_session_ids.length) {
    throw new Error(`Duplicate haystack session ID for ${question.question_id}.`);
  }
  const rows = question.haystack_sessions.flatMap((turns, index) => {
    const time = instant(question.haystack_dates[index]);
    if (time > now) return [];
    const content = turns.filter((turn) => turn.content.trim()).map((turn) => `${turn.role}: ${turn.content}`).join("\n");
    if (!content) return [];
    return [{
      id: `session_${index}`,
      session_id: question.haystack_session_ids[index],
      content,
      valid_from: new Date(time).toISOString(),
    }];
  });
  const sessionByNode = new Map(rows.map((row) => [row.id, row.session_id]));
  const answerable = !question.question_id.endsWith("_abs");
  const expected = new Set(answerable ? question.answer_session_ids : []);
  if (answerable && !expected.size) throw new Error(`No evidence session IDs for ${question.question_id}.`);
  const eligibleSessions = new Set(rows.map((row) => row.session_id));
  const unavailable = [...expected].filter((id) => !eligibleSessions.has(id));
  if (unavailable.length > 0) {
    throw new Error(`Evidence sessions unavailable at question time for ${question.question_id}: ${unavailable.join(", ")}`);
  }
  const service = new MemoryService({ dbPath: ":memory:", config: { trace: false } });
  try {
    const start = performance.now();
    service.bulkLoad(rows);
    service.refresh(now);
    let preparing = true;
    if (embedder && sessions) await service.useEmbedder({
      model: embedder.model,
      dimensions: embedder.dimensions,
      isNeural: embedder.isNeural,
      embed: (texts) => preparing ? sessions.embed(texts) : embedder.embed(texts),
    });
    preparing = false;
    const prepareMs = performance.now() - start;
    return await evaluateEvidence(service, {
      id: question.question_id, type: question.question_type, text: question.question, expected, answerable,
    }, { topK: k, now, prepareMs, evidenceId: (node) => sessionByNode.get(node) });
  } finally {
    service.close();
  }
}

export async function runLongMemEval(options: {
  file: string; topK: number; limit?: number; embedder?: Embedder;
  onProgress?: (evaluated: number, total: number) => void;
}) {
  if (statSync(options.file).size > 512 * 1024 * 1024) throw new Error("Use the LongMemEval_S file with this runner (maximum 512 MiB).");
  const data = readFileSync(options.file);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const questions: unknown = JSON.parse(data.toString("utf8"));
  if (!Array.isArray(questions) || !questions.length) throw new Error("Expected a LongMemEval JSON array.");
  const selected = questions.slice(0, options.limit);
  const sessions = options.embedder ? sessionEmbeddings(options.embedder) : undefined;
  const results: EvidenceTrial[] = [];
  const ids = new Set<string>();
  for (const question of selected) {
    if (!isQuestion(question)) throw new Error(`Invalid LongMemEval instance at index ${ids.size}.`);
    if (ids.has(question.question_id)) throw new Error(`Duplicate LongMemEval question ID: ${question.question_id}`);
    ids.add(question.question_id);
    results.push(...await evaluateQuestion(question, options.topK, options.embedder, sessions));
    if (ids.size % 25 === 0 || ids.size === selected.length) options.onProgress?.(ids.size, selected.length);
  }
  return {
    suite: "LongMemEval",
    granularity: "session",
    dataset_sha256: sha256,
    questions_available: questions.length,
    questions_evaluated: selected.length,
    top_k: options.topK,
    embedding_model: options.embedder?.model ?? null,
    session_embedding_cache: sessions?.stats ?? null,
    summary: summarizeEvidence(results),
    results,
  };
}
