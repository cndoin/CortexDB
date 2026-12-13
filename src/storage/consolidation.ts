import { auditTaskReviews } from "./candidate-review.js";
import { typeOf } from "../engine/memory-types.js";
import { isCurrentlyTrue, isExpired } from "../engine/temporal.js";
import type { MemoryService } from "./service.js";
import { evaluateRetention, type RetentionPolicy } from "./retention.js";

export function consolidateMemories(
  service: MemoryService,
  policy: RetentionPolicy,
  options: { now: number; archive: boolean },
) {
  const inspect = () => {
    const archived = new Set((service.store.db.prepare(
      "SELECT id FROM memory_nodes WHERE archived_at IS NOT NULL",
    ).pluck().all() as string[]));
    const nodes = service.allNodesAsNodes().filter((node) => !archived.has(node.id));
    const groups = new Map<string, string[]>();
    for (const node of nodes) {
      if (typeOf(node) === "CONSTRAINT" || !isCurrentlyTrue(node, options.now)) continue;
      // Identical text can represent independent approvals for distinct runtimes.
      if (node.session_id?.startsWith("scoped-task:")) continue;
      const key = JSON.stringify([
        node.session_id,
        node.topic, typeOf(node), node.content.normalize("NFC").trim().replace(/\s+/g, " "),
      ]);
      const group = groups.get(key);
      if (group) group.push(node.id);
      else groups.set(key, [node.id]);
    }
    const historical = nodes.filter((node) => typeOf(node) !== "CONSTRAINT" && isExpired(node, options.now));
    const { decisions } = evaluateRetention(historical, policy, options.now);
    const archive = decisions.filter(({ action }) => action === "archive");
    return {
      at: new Date(options.now).toISOString(),
      task_reviews: auditTaskReviews(service, options.now),
      duplicate_candidates: [...groups.values()].filter((ids) => ids.length > 1),
      archive_candidates: archive,
      erase_recommendations: decisions.filter(({ action }) => action === "erase"),
      archived: options.archive && archive.length
        ? service.archive(archive.map(({ id }) => id), { at: options.now }).archived
        : 0,
    };
  };
  const transaction = service.store.db.transaction(inspect);
  return options.archive ? transaction.immediate() : transaction();
}
