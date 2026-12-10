import { createHash } from "node:crypto";
import type { CapturedCandidate } from "../engine/learning.js";
import { screenForStorage } from "../engine/redact.js";

const severe = /^(?:(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\s+)?(?:\[(ERROR|FATAL|CRITICAL)\]|(ERROR|FATAL|CRITICAL))\s*(?::\s*|\s+)(.+)$/i;
const maximumGroups = 100;

/** Group observed failure messages within one log snapshot without inferring a cause. */
export function extractLogCandidates(text: string, source: string, now: number): CapturedCandidate[] {
  const groups = new Map<string, { firstLine: number; count: number }>();
  const captured_at = new Date(now).toISOString();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const match = severe.exec(line.trimEnd());
    if (!match) continue;
    const message = match[3].trim();
    if (!message || message.length > 1_000) continue;
    const screened = screenForStorage(message);
    if (screened.refuse) continue;
    const key = `${(match[1] || match[2]).toUpperCase()} ${screened.content}`;
    const existing = groups.get(key);
    if (existing) existing.count++;
    else if (groups.size < maximumGroups) groups.set(key, { firstLine: index + 1, count: 1 });
  }

  return [...groups].map(([message, { firstLine, count }]) => {
    const digest = createHash("sha256").update(message).digest("hex");
    return {
      id: `cand_${digest.slice(0, 16)}`,
      content: `Observed ${message} (${count} occurrence${count === 1 ? "" : "s"} in this log snapshot)`,
      provenance: `${source}:${firstLine}`,
      confidence: 0.5,
      because: "explicit failure level in a local log",
      state: "candidate",
      established_by: [],
      digest,
      captured_at,
    };
  });
}
