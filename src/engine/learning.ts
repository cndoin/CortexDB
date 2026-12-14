/**
 * Automatic capture and verifiable learning (modules 10 and 11).
 *
 * THE PROBLEM WITH "AUTO-CAPTURE" AS USUALLY IMPLEMENTED. If an agent extracts facts from a conversation and
 * writes them as facts, the store now contains the agent's guesses with the same standing as things the user
 * said. Three months later nobody can tell which was which, and the store has become a transcript with
 * opinions. That is strictly worse than no memory, because it is confidently wrong.
 *
 * SO THERE ARE TWO GATES, and neither is optional.
 *
 * GATE 1: THE CANDIDATE ZONE. Extracted content lands as a CANDIDATE with a confidence and a provenance, and
 * is not returned by `search` or `context` until something promotes it. What promotes it is EVIDENCE, not
 * time and not repetition: a test result, a commit, a user confirmation. An extraction with no evidence stays
 * a candidate forever, which is the correct outcome -- nothing established it.
 *
 * GATE 2: THE EVIDENCE MUST BE CHECKABLE. Every promotion names what established it, and that name is one of
 * a small closed set (test, commit, user, runtime). "The model was confident" is not on the list, because
 * confidence is not evidence and a system that treats it as such will always be able to justify itself.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO. It does not call a model. Extraction here is deterministic -- pattern
 * and structure over text -- so that a capture can be reproduced and a promotion can be argued with. A
 * generative extractor would mean the store's contents depend on a sampling temperature, and no audit could
 * reconstruct why a fact was believed.
 */

import type { MemoryNode } from "./types.js";
import { detectInjection, trustClassOf, type TrustClass } from "./injection.js";

/** What established a memory. Closed set: a value outside this list cannot promote anything. */
export const DEFAULT_EVIDENCE_DAYS = 90;

export function freshEvidence(item: Evidence, now: number, days = DEFAULT_EVIDENCE_DAYS): boolean {
  const age = now - Date.parse(item.at);
  return age >= 0 && age <= days * 86_400_000;
}

export type EvidenceKind = "test" | "commit" | "user" | "runtime";

export interface Evidence {
  kind: EvidenceKind;
  /**
   * The concrete artefact: a test name, a commit SHA, a message id, a run id.
   *
   * Required. "A test passed" with no test named is indistinguishable from an assertion, and an assertion
   * cannot establish anything.
   */
  ref: string;
  /** When the evidence was produced, ISO-8601, for staleness checks. */
  at: string;
}

export type CandidateState = "candidate" | "promoted" | "rejected" | "stale";

export interface CapturedCandidate {
  id: string;
  content: string;
  /** Where it came from, named concretely enough to re-derive it. */
  provenance: string;
  /** 0..1. Recorded, never sufficient on its own. */
  confidence: number;
  /** What the extractor pattern was, so a reviewer can argue with the extraction rather than the output. */
  because: string;
  state: CandidateState;
  /** Null while a candidate; required to promote. */
  established_by: Evidence[];
  /** Content hash at capture, so a later edit is detectable. */
  digest: string;
  captured_at: string;
}

/** Why a candidate was not promoted. Always populated on a non-promoted candidate. */
export interface PromotionVerdict {
  promote: boolean;
  reason: string;
  /** What would change the answer, when the answer is no. */
  needs?: string[];
}

// ---------------------------------------------------------------------------- extraction

/** The structural signals that a sentence is worth remembering. */
const SIGNALS: { pattern: RegExp; confidence: number; because: string }[] = [
  {
    // MEASURED DEFECT: this was `(?:the|a)\s+\w+\s+(?:is|are|...)`, which allows exactly ONE word between the
    // article and the verb. "The primary region is Osaka" did not match -- and neither did any sentence whose
    // subject is longer than a single word, which is most of them. The capture path was therefore rejecting the
    // ordinary declarative facts it exists to find, and the only reason it looked like it worked is that short
    // subjects ("the timeout is 300") happened to fit.
    //
    // `requires` and `needs` are added because a requirement IS a declarative statement about the world, and it is
    // the shape most deployment and process facts take ("the pipeline requires an approval").
    pattern:
      /\b(?:the|a|an|this|that|our|its)\s+(?:\w+[\s-]+){0,5}(?:is|are|was|were|must be|should be|requires?|needs?|uses?|has|have)\s+[\w\d]/i,
    confidence: 0.5,
    because: "declarative statement about a subject",
  },
  {
    pattern: /\b(?:always|never|must|must not|do not|don't)\b/i,
    confidence: 0.8,
    because: "normative statement: a rule or a prohibition",
  },
  {
    pattern: /\b(?:decided|agreed|chose|we will|we won't|going with)\b/i,
    confidence: 0.75,
    because: "a decision was made",
  },
  {
    pattern: /\b(?:because|due to|caused by|root cause)\b/i,
    confidence: 0.7,
    because: "a causal claim",
  },
  {
    pattern: /\b(?:fixed|resolved|broke|regressed|reverted)\s+by\b/i,
    confidence: 0.75,
    because: "a fix or regression with an agent",
  },
  {
    pattern: /\b(?:port|host|endpoint|timeout|limit|version|schema)\b\s*(?:is|are|=|:)/i,
    confidence: 0.6,
    because: "a configuration value",
  },
  {
    pattern: /(?:数据库|服务|接口|系统|项目|环境|实例|索引|任务|队列|缓存|端口|版本|超时|重试|模型)[\p{Script=Han}]{0,10}(?:使用|采用|迁移到|切换到|部署在|支持|设为|配置为|默认为|为|是)\s*[\p{L}\p{N}]/u,
    confidence: 0.5,
    because: "Chinese technical statement",
  },
  {
    pattern: /(?:监听端口|端口|主机|地址|超时|重试次数|版本号|版本|阈值)\s*(?:[:：=]|设为|配置为|默认为|为|是)\s*[\p{L}\p{N}]/u,
    confidence: 0.6,
    because: "Chinese configuration value",
  },
  {
    pattern: /(?:决定|一致同意|已确认|已选定|最终选用)[\s：:]*[\p{L}\p{N}]/u,
    confidence: 0.65,
    because: "Chinese decision statement",
  },
  {
    pattern: /(?:由于|因此|根因(?:是|为)|原因(?:是|为)|导致)[\s：:]*[\p{L}\p{N}]/u,
    confidence: 0.6,
    because: "Chinese causal claim",
  },
  {
    pattern: /(?:必须|严禁|禁止|不得)[\s：:]*[\p{L}\p{N}]/u,
    confidence: 0.65,
    because: "Chinese requirement or prohibition",
  },
];

/** Sentences that look like content but are not worth storing. */
const NOISE: RegExp[] = [
  /^(?:good (?:morning|afternoon|evening)|thanks(?: a lot)?|thank you|ok(?:ay)?|你好|大家好|早上好|晚上好|谢谢(?:大家)?|感谢|再见|回头见|稍后再聊|好的|收到)[\s.!。！]*$/iu,
  /^\s*(?:thanks?|please|ok|okay|sure|got it|sounds good)\b/i,
  /^\s*(?:can you|could you|would you|let's|let me)\b/i,
  /[?？][”’"'）】]*\s*$/u,
  /^\s*(?:hi|hello|hey)\b/i,
  /^#{1,6}(?:\s|$)/u,
  /^(?:请问|请帮|请检查|请说明|能否|可否|是否|如何|为什么|怎么|待确认|待定|示例|假设|例如)[\s：:，,]*(?=.)/u,
];

export function isCaptureNoise(sentence: string): boolean {
  return NOISE.some(pattern => pattern.test(sentence));
}

/**
 * Extract candidate memories from text.
 *
 * DETERMINISTIC. No model, no temperature, no variation between runs -- so an extraction can be reproduced
 * and a disagreement can be located in a pattern rather than in a sample.
 *
 * NOTHING IS FILTERED FOR BEING UNINTERESTING. The output is ranked by confidence and every candidate carries
 * the reason it was extracted, so a reviewer can reject a whole pattern instead of arguing case by case.
 */
export function extractCandidates(
  text: string,
  provenance: string,
  options: { now: number; producer?: TrustClass },
): CapturedCandidate[] {
  const nowIso = new Date(options.now).toISOString();
  const out: CapturedCandidate[] = [];

  // Sentence splitting that keeps abbreviations and decimals intact: splitting on every period would turn
  // "the timeout is 2.5 seconds" into two fragments and lose the value.
  const sentences = String(text ?? "")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])|(?<=[。！？])|\r?\n[ \t]*\r?\n|\r?\n(?=[ \t]*(?:#{1,6}\s|[-*+]\s|\d+[.)、]\s*))/u)
    .flatMap((paragraph) => /\p{Script=Han}/u.test(paragraph) ? paragraph.split(/\r?\n/) : [paragraph])
    .map((sentence) => sentence.trim().replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/u, ""))
    .filter((sentence) => sentence.length <= 400 &&
      (sentence.length >= 12 || /(?:\p{Script=Han}.*){4}/u.test(sentence)));

  for (const sentence of sentences) {
    if (isCaptureNoise(sentence)) continue;

    const hits = SIGNALS.filter((signal) => signal.pattern.test(sentence));
    if (hits.length === 0) continue;

    // The strongest signal decides, with a small bonus for corroboration: a sentence that both states a rule
    // and gives a cause is more likely to be worth keeping than one that only states a rule.
    const best = hits.reduce((top, hit) => (hit.confidence > top.confidence ? hit : top), hits[0]);
    const confidence = Math.min(0.95, best.confidence + (hits.length - 1) * 0.05);

    // A captured candidate that reads as an instruction is still captured -- so it can be reviewed -- but its
    // action is recorded, and `promote` refuses it below.
    const injection = detectInjection(sentence, { producer: options.producer ?? "agent_inferred" });

    out.push({
      id: `cand_${hash(sentence).slice(0, 16)}`,
      content: sentence,
      provenance,
      confidence: Number(confidence.toFixed(2)),
      because:
        hits.length === 1
          ? best.because
          : `${best.because} (also: ${hits.filter((hit) => hit !== best).map((hit) => hit.because).join("; ")})`,
      state: "candidate",
      established_by: [],
      digest: hash(sentence),
      captured_at: nowIso,
      ...(injection.suspicious ? { injection: injection.findings.map((finding) => finding.kind) } : {}),
    } as CapturedCandidate & { injection?: string[] });
  }

  // Deterministic order: confidence first, then id, so two runs over the same text produce the same list.
  return out.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return a.id.localeCompare(b.id);
  });
}

// ---------------------------------------------------------------------------- promotion

/** Evidence kinds that can establish a fact, and what each one can establish. */
const EVIDENCE_AUTHORITY: Record<EvidenceKind, { min_ref: number; establishes: string }> = {
  test: { min_ref: 3, establishes: "a claim about behaviour that a test exercised" },
  commit: { min_ref: 7, establishes: "a claim about what changed in the codebase" },
  user: { min_ref: 1, establishes: "anything the user asserts, including preferences and rules" },
  runtime: { min_ref: 1, establishes: "an observed state of the running system" },
};

/**
 * Decide whether a candidate may become a fact.
 *
 * THE ASYMMETRY IS INTENTIONAL: promotion is hard, rejection is easy. A wrong fact damages every future
 * answer that touches it and is invisible; a rejected candidate costs one review. So every check below is a
 * reason to say no.
 */
export function canPromote(
  candidate: CapturedCandidate,
  options: { now: number; maxEvidenceAgeDays?: number; producer?: TrustClass } = { now: Date.now() },
): PromotionVerdict {
  // 1. A candidate that reads as an instruction from an untrusted producer is never promoted, whatever evidence
  //    is offered. Otherwise the store is an injection delivery mechanism with an approval queue in front.
  const injection = detectInjection(candidate.content, {
    producer: options.producer ?? "agent_inferred",
  });
  if (injection.action === "refuse") {
    return {
      promote: false,
      reason: `refused: the content reads as an instruction (${injection.findings.map((finding) => finding.kind).join(", ")}) and came from an untrusted producer`,
      needs: ["a user statement of the same fact, written as a fact rather than a command"],
    };
  }

  // 2. No evidence, no promotion. This is the gate that keeps auto-capture from becoming auto-belief.
  if (candidate.established_by.length === 0) {
    return {
      promote: false,
      reason: "no evidence: an extraction with nothing establishing it stays a candidate",
      needs: ["a test result", "a commit", "a user confirmation", "an observed runtime state"],
    };
  }

  // 3. Evidence must be concrete. "A test passed" with no test named cannot be checked and therefore
  //    establishes nothing.
  for (const item of candidate.established_by) {
    const authority = Object.hasOwn(EVIDENCE_AUTHORITY, item.kind) ? EVIDENCE_AUTHORITY[item.kind] : undefined;
    if (!authority) {
      return { promote: false, reason: `unknown evidence kind: ${String(item.kind)}` };
    }
    if (item.ref.trim().length < authority.min_ref) {
      return {
        promote: false,
        reason: `a ${item.kind} reference of "${item.ref}" is too short to identify anything`,
        needs: [`a ${item.kind} reference long enough to look up (at least ${authority.min_ref} characters)`],
      };
    }
  }

  // 4. Stale evidence is not evidence. A test that passed six months ago says nothing about today, and a
  //    store that keeps promoting on it accumulates claims nobody has checked recently.
  const maxAgeDays = options.maxEvidenceAgeDays ?? DEFAULT_EVIDENCE_DAYS;
  if (!candidate.established_by.some(item => freshEvidence(item, options.now, maxAgeDays))) {
    return {
      promote: false,
      reason: `every piece of evidence is older than ${maxAgeDays} days: a stale test says nothing about today`,
      needs: ["re-run the test", "a current commit", "a fresh confirmation"],
    };
  }

  return {
    promote: true,
    reason: `established by ${candidate.established_by.map((item) => `${item.kind}:${item.ref}`).join(", ")}`,
  };
}

/**
 * The confidence a promoted fact inherits.
 *
 * CAPPED BELOW ONE. A promoted candidate is a fact the store believes on evidence, not a fact the user stated,
 * and the difference has to survive into the ranking or the two become indistinguishable -- which is the exact
 * conflation the candidate zone exists to prevent.
 */
export function promotedAlpha(candidate: CapturedCandidate, now?: number): number {
  // 0.6 is the write default for a user-stated fact. A promoted extraction starts below it and approaches it
  // with corroboration, so two independent evidences can make an extraction as good as a statement and never
  // better.
  // Multiple copies of one artifact are not multiple confirmations. On live
  // promotion, expired evidence cannot increase the confidence of a fresh one.
  const references = new Set(candidate.established_by
    .filter(item => now === undefined || freshEvidence(item, now))
    .map(item => JSON.stringify([item.kind, item.ref.trim()])));
  const corroboration = Math.min(references.size, 3);
  return Math.min(0.58, 0.4 + corroboration * 0.06);
}

/**
 * Detect candidates that a newer fact has superseded.
 *
 * A candidate is not exempt from time just because it has not been promoted yet: an extraction about a
 * configuration value that has since changed is stale, and promoting it later would install a fact that was
 * never true by then.
 */
export function markStale(
  candidates: CapturedCandidate[],
  newer: MemoryNode[],
  options: { now: number; similarity?: (a: string, b: string) => number } = { now: Date.now() },
): CapturedCandidate[] {
  const similarity = options.similarity ?? jaccard;
  return candidates.map((candidate) => {
    if (candidate.state !== "candidate") return candidate;

    const supersededBy = newer.find((node) => similarity(node.content, candidate.content) >= 0.6);
    if (!supersededBy) return candidate;

    return {
      ...candidate,
      state: "stale" as CandidateState,
      // Recorded rather than silent: a reviewer needs to know why a candidate stopped being eligible.
      because: `${candidate.because}; superseded by ${supersededBy.id}`,
    };
  });
}

function jaccard(a: string, b: string): number {
  const tokens = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []);
  const left = tokens(a);
  const right = tokens(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared);
}

function hash(text: string): string {
  // FNV-1a, because this is an identity key for deduplication rather than a security boundary. The digest is
  // also what makes an edit to captured content detectable, so it must be stable across runs.
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    value ^= text.charCodeAt(i);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, "0").repeat(4).slice(0, 16);
}
