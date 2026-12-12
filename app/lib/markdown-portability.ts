import { createHash } from "node:crypto";
import { classifyMemory, TYPE_PROFILES } from "@/src/engine/memory-types";
import { importMarkdown } from "@/src/storage/markdown";
import { EXPORT_FORMAT, EXPORT_VERSION, parseExport } from "@/src/storage/portability";

export function parseMarkdownUpload(upload: string, fileHash: string) {
  const parsed = importMarkdown(upload);
  const now = new Date().toISOString();
  const nodes = parsed.facts.map((fact, index) => {
    const number = index + 1;
    const instant = (value: string | undefined, field: string) => {
      if (value === undefined) return null;
      const time = Date.parse(value);
      if (!Number.isFinite(time)) throw new Error(`Invalid ${field} for Markdown memory ${number}.`);
      return new Date(time).toISOString();
    };
    const validFrom = instant(fact.valid_from, "valid_from") ?? now;
    const validTo = instant(fact.valid_to, "valid_to");
    const invalidatedAt = instant(fact.invalidated_at, "invalidated_at");
    if (validTo !== null && validTo <= validFrom) throw new Error(`Invalid validity interval for Markdown memory ${number}.`);
    const isGuardrail = fact.is_guardrail ?? false;
    const source = fact.source_authority ?? "USER_STATED";
    if (source !== "USER_STATED" && source !== "AI_INFERRED") throw new Error(`Invalid source for Markdown memory ${number}.`);
    const type = fact.memory_type ?? classifyMemory(fact.content, { is_guardrail: isGuardrail }).type;
    if (!Object.hasOwn(TYPE_PROFILES, type)) {
      throw new Error(`Invalid type or guardrail for Markdown memory ${number}.`);
    }
    // Use stable IDs for retries of the same upload, including facts without IDs.
    const id = fact.id ?? "md_" + createHash("sha256").update(`${fileHash}:${index}`).digest("hex");
    return {
      id,
      content: fact.content,
      valid_from: validFrom,
      valid_to: validTo,
      recorded_at: validFrom,
      invalidated_at: invalidatedAt,
      source_authority: source,
      alpha: 0.6,
      validation_count: 0,
      last_activated_at: validFrom,
      is_guardrail: isGuardrail,
      session_id: "",
      topic: fact.topic ?? "",
      memory_type: isGuardrail ? "CONSTRAINT" : type,
    };
  });
  return {
    document: parseExport({
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      exported_at: now,
      generator: "cortexdb-inspector-markdown",
      counts: { nodes: nodes.length, edges: 0 },
      nodes,
      edges: [],
    }),
    warnings: parsed.warnings,
  };
}
