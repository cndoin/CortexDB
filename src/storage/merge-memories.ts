import { createHash } from "node:crypto";
import { canSupersede, typeOf } from "../engine/memory-types.js";
import { nodeFromRow } from "../engine/node.js";
import { isCurrentlyTrue, toMillis } from "../engine/temporal.js";
import type { MemoryService } from "./service.js";

export function consolidateSelectedMemories(service: MemoryService, preferredId: string, ids: string[], apply?: string) {
  const replacements = [...new Set([preferredId, ...ids])];
  if (replacements.length < 2 || replacements.length > 20) {
    throw new Error("Select between two and twenty distinct memories.");
  }

  const reconcile = service.store.db.transaction(() => {
    const now = Date.now();
    const nodes = replacements.map((id) => {
      const row = service.store.getNode(id);
      if (!row || row.archived_at != null) throw new Error(`Memory ${id} is missing or archived.`);
      const node = nodeFromRow(row);
      if (node.session_id?.startsWith("scoped-task:")) throw new Error("Runtime-specific approvals must be reviewed separately.");
      if (node.is_guardrail || !isCurrentlyTrue(node, now) || (toMillis(node.recorded_at) ?? Infinity) > now) {
        throw new Error(`Memory ${id} is a guardrail or is not currently valid.`);
      }
      return node;
    });
    const preferred = nodes[0];
    const type = typeOf(preferred);
    if (nodes.some((node) => typeOf(node) !== type || node.topic !== preferred.topic || node.session_id !== preferred.session_id ||
        !canSupersede(node, preferred).allowed)) {
      throw new Error("Choose supersedable memories with the same type, topic and session.");
    }

    const summary = {
      preferred: preferred.id,
      memories: nodes.map(({ id, content, valid_from, valid_to, recorded_at, source_authority }) => ({
        id, content, valid_from, valid_to, recorded_at, source_authority,
      })),
      type,
      topic: preferred.topic,
    };
    const receipt = createHash("sha256").update(JSON.stringify([service.store.db.name, preferredId, nodes])).digest("hex");
    if (apply === undefined) return { ...summary, receipt };
    if (apply !== receipt) throw new Error("The selected memories changed. Preview the merge again.");

    const merged = service.upsert({
      content: preferred.content,
      source: preferred.source_authority,
      topic: preferred.topic,
      memory_type: type,
      session_id: preferred.session_id,
      valid_to: preferred.valid_to,
      replaces: replacements,
    });
    if (merged.superseded.length !== replacements.length) throw new Error("The merge did not supersede every selected memory.");
    return { id: merged.node.id, superseded: merged.superseded, commit: merged.commit };
  });
  return apply === undefined ? reconcile() : reconcile.immediate();
}
