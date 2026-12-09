/**
 * The V2 MCP tool surface (module 16).
 *
 * WHY A NEW SURFACE RATHER THAN MORE ARGUMENTS ON THE OLD ONE. Eight tools accumulated, each reasonable on
 * its own, and together they exposed the implementation instead of the capability: a caller had to know
 * that `memory_compile_context` was the read path, that `memory_verify_action` was the policy path, and
 * that `memory_log` was how you found out what had happened. Nothing described the loop an agent actually
 * runs -- record, recall, check, act -- so every client author rediscovered it from the source.
 *
 * THE EIGHT CORE TOOLS, and the shape of each:
 *
 *   memory_record       write a fact, optionally superseding others
 *   memory_recall       retrieve a budgeted context with evidence
 *   memory_related      walk the graph from a fact
 *   memory_timeline     what was true, and when
 *   memory_conflicts    what contradicts what
 *   memory_check_action evaluate a proposed action against policy
 *   memory_history      what changed, in commit order
 *   memory_stats        what is in the store
 *
 * EACH DESCRIPTION NAMES WHAT THE TOOL DOES NOT KNOW. An agent reading a confident description will
 * over-trust the result, so "recall may omit facts that did not fit" and "check_action cannot evaluate a
 * prose rule" are in the description rather than in a doc page nobody opens.
 *
 * BACKWARD COMPATIBILITY IS A TRANSLATION, NOT A PERMANENT ALIAS SET. The old names are declared so an
 * existing client keeps working, and each forwards to a core tool through a documented mapping. That
 * mapping is the thing to delete when the clients have moved; keeping the old implementations alongside the
 * new ones would mean two behaviours to keep correct, which is how a compatibility layer becomes the
 * product.
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** True when the tool mutates the store, so a read-only connection can refuse it. */
  writes: boolean;
  /** Which core tool this one forwards to, when it is a legacy alias. */
  forwardsTo?: string;
}

const EDGE_KINDS = ["CAUSED_BY", "SUPPORTS", "CONSTRAINED_BY", "REPLACED_BY"] as const;

/** The eight core tools. Order is stable because it is what a client displays. */
export const CORE_TOOLS: ToolDefinition[] = [
  {
    name: "memory_record",
    description:
      "Record a fact. Pass `replaces` with the ids of facts this supersedes: they are invalidated " +
      "(kept, never deleted) and a REPLACED_BY edge is created, so a later query phrased in the OLD " +
      "vocabulary still resolves to the new fact. " +
      "Writes from an agent are recorded as AI_INFERRED. This tool cannot upgrade a fact to " +
      "USER_STATED: only a user-controlled entry point can do that, which is why `source` is absent.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "The fact, as one clear sentence." },
        valid_from: {
          type: "string",
          description:
            "ISO-8601 instant from which this fact is true. Defaults to now. A future instant is " +
            "accepted: the fact exists but is not returned until that time.",
        },
        replaces: {
          type: "array",
          items: { type: "string" },
          description: "Ids of facts this one supersedes.",
        },
        links: {
          type: "array",
          items: {
            type: "object",
            properties: {
              to: { type: "string" },
              kind: { type: "string", enum: [...EDGE_KINDS] },
            },
            required: ["to", "kind"],
          },
          description: "Typed causal links to existing facts.",
        },
        is_guardrail: {
          type: "boolean",
          description:
            "True for a rule that must be enforced rather than merely retrieved. A guardrail is " +
            "evaluated by memory_check_action and is never dropped from a context for being low-ranked.",
        },
        topic: { type: "string", description: "Grouping label." },
        session_id: { type: "string", description: "Which session this came from." },
        request_id: {
          type: "string",
          description: "Idempotency key. Reuse it when retrying this exact write.",
        },
      },
      required: ["content"],
    },
    writes: true,
  },
  {
    name: "memory_recall",
    description:
      "Retrieve a context that fits a token budget, with the evidence for every memory in it. " +
      "The budget applies to the WHOLE response, not just the memory text, so what you receive really " +
      "does fit. " +
      "LIMITS: facts that did not fit are reported in `omitted` with a count; a memory whose content was " +
      "shortened is marked `excerpt: true` and can be re-read by id; a response reporting verdict " +
      "INFEASIBLE could not fit the rules that apply to your request, which is a budget problem rather " +
      "than an answer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are trying to answer or do." },
        max_tokens: {
          type: "number",
          description: "Ceiling for the entire response. Defaults to 800.",
        },
        top_k: { type: "number", description: "Candidate pool size before packing. Defaults to 20." },
        as_of: {
          type: "string",
          description:
            "ISO-8601 instant to answer as of. Omit for now. A past instant returns what was true then, " +
            "including facts since superseded.",
        },
        route: {
          type: "boolean",
          description:
            "Let the router choose the retrieval strategy. Defaults to true. The plan, with its reasons, " +
            "is returned so you can see what ran.",
        },
        latency_budget_ms: {
          type: "number",
          description: "Drop expensive paths that cannot finish in this time. Omit for no ceiling.",
        },
      },
      required: ["query"],
    },
    writes: false,
  },
  {
    name: "memory_related",
    description:
      "Walk the causal graph outward from one fact. " +
      "Edge kinds carry different weight: CAUSED_BY and SUPPORTS 1.0, CONSTRAINED_BY 1.5, REPLACED_BY 2.0. " +
      "LIMITS: this returns what the graph REACHES, not what is relevant to any question. An indirect call " +
      "the engine could not resolve is absent from the result rather than reported as no edge, so a " +
      "missing link is not evidence that no link exists.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Fact id to start from." },
        direction: {
          type: "string",
          enum: ["out", "in", "both"],
          description: "Which way to walk. Defaults to out.",
        },
        depth: { type: "number", description: "Hop limit. Defaults to 2, maximum 6." },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...EDGE_KINDS] },
          description: "Restrict to these edge kinds. Omit for all.",
        },
      },
      required: ["id"],
    },
    writes: false,
  },
  {
    name: "memory_timeline",
    description:
      "What was true, and when. Returns version chains in order, with validity intervals and the " +
      "instant each version was recorded. " +
      "Two clocks are reported separately: `valid_from`/`valid_to` say when a fact was TRUE in the world; " +
      "`recorded_at`/`invalidated_at` say when the store learned it. A retroactive correction has a recent " +
      "`recorded_at` and an older `valid_from`, and this tool is the only way to see that difference.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Fact id, to return its whole chain." },
        topic: { type: "string", description: "Return every chain in this topic instead." },
        from: { type: "string", description: "ISO-8601 lower bound on valid time." },
        to: { type: "string", description: "ISO-8601 upper bound on valid time." },
      },
    },
    writes: false,
  },
  {
    name: "memory_conflicts",
    description:
      "Report facts that cannot both be true: the same subject and attribute asserted with incompatible " +
      "values while both were in force. " +
      "LIMITS: a conflict is DETECTED from text by a narrow pattern set, so a pair the extractor could not " +
      "parse is listed in `unparsed` rather than guessed at. Nothing is resolved automatically -- " +
      "`suggestion` proposes, and applying it is a separate action a human should take.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "Restrict to one topic." },
        severity: {
          type: "string",
          enum: ["critical", "warning", "info", "all"],
          description: "Minimum severity to report. Defaults to all.",
        },
        as_of: { type: "string", description: "ISO-8601 instant to evaluate as of. Defaults to now." },
      },
    },
    writes: false,
  },
  {
    name: "memory_check_action",
    description:
      "Evaluate a proposed action against the rules that apply to it, before performing it. " +
      "Returns ALLOW, DENY, REQUIRE_CONFIRMATION or UNDECIDED. " +
      "READ THE VERDICT CAREFULLY: UNDECIDED means a rule that could have prevented this action could not " +
      "be evaluated mechanically. It is NOT approval. REQUIRE_CONFIRMATION returns a token bound to this " +
      "exact action, principal, project and environment; a token issued for staging cannot be replayed " +
      "against production.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "The action as you would perform it, including the command or the object it targets.",
        },
        environment: {
          type: "string",
          description: "production, staging, development. A rule scoped to one environment does not apply outside it.",
        },
        project: { type: "string", description: "Project or service slug the action targets." },
        principal: { type: "string", description: "Who is acting, so principal-scoped rules can bind." },
      },
      required: ["action"],
    },
    writes: false,
  },
  {
    name: "memory_history",
    description:
      "Recent changes in commit order, for auditing what the store learned and when. " +
      "Every write is a commit with a diff of the rows it touched. " +
      "LIMITS: this is the store's own ledger. It says what was recorded, not whether the recorded fact " +
      "was true -- use memory_conflicts for that.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many commits. Defaults to 20, maximum 200." },
        since: { type: "string", description: "ISO-8601 lower bound on commit time." },
      },
    },
    writes: false,
  },
  {
    name: "memory_stats",
    description:
      "What is in the store: facts, edges, guardrails, topics, and the schema version. " +
      "Use this to decide whether a recall returned little because the store is empty or because the query " +
      "was poor -- those are different problems and the counts distinguish them.",
    inputSchema: {
      type: "object",
      properties: {
        topics: { type: "boolean", description: "Include a per-topic breakdown." },
      },
    },
    writes: false,
  },
];

/**
 * Legacy names, each forwarded to a core tool.
 *
 * The mapping is deliberately explicit rather than a rename table: `memory_upsert` to `memory_record` is
 * obvious, but `memory_compile_context` to `memory_recall` is a CHANGE OF CONTRACT (the budget now applies
 * to the whole response) and a client relying on the old token semantics needs to be told that by the
 * description, not by a breaking surprise.
 */
export const LEGACY_TOOLS: (ToolDefinition & { forwardsTo: string })[] = [
  {
    name: "memory_upsert",
    description: "[deprecated: use memory_record] Record a fact. Kept so existing clients keep working.",
    inputSchema: CORE_TOOLS[0].inputSchema,
    writes: true,
    forwardsTo: "memory_record",
  },
  {
    name: "memory_compile_context",
    description:
      "[deprecated: use memory_recall] The token ceiling now applies to the whole response rather than to " +
      "the memory text alone, so a call that previously received slightly more than max_tokens will now " +
      "receive at most that. Kept so existing clients keep working.",
    inputSchema: CORE_TOOLS[1].inputSchema,
    writes: false,
    forwardsTo: "memory_recall",
  },
  {
    name: "memory_record_causal",
    description: "[deprecated: use memory_record with `links`] Link two facts. Kept for compatibility.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        kind: { type: "string", enum: [...EDGE_KINDS] },
      },
      required: ["from", "to", "kind"],
    },
    writes: true,
    forwardsTo: "memory_record",
  },
  {
    name: "memory_verify_action",
    description: "[deprecated: use memory_check_action] Verify an action. Kept for compatibility.",
    inputSchema: CORE_TOOLS[5].inputSchema,
    writes: false,
    forwardsTo: "memory_check_action",
  },
  {
    name: "memory_log",
    description: "[deprecated: use memory_history] Recent commits. Kept for compatibility.",
    inputSchema: CORE_TOOLS[6].inputSchema,
    writes: false,
    forwardsTo: "memory_history",
  },
];

/**
 * Maintenance tools, which are neither part of the record/recall/check loop nor deprecated.
 *
 * They were missing from the first version of this catalogue, which is worth stating: replacing a tool list
 * wholesale silently drops whatever the new list forgot, and the things it forgot here were the three that
 * repair or reverse a store. A catalogue is a contract, so the counts are asserted in the tests.
 */
export const MAINTENANCE_TOOLS: ToolDefinition[] = [
  {
    name: "memory_reinforce",
    description:
      "Record that these facts were confirmed again. Reinforcement raises a fact's activity weight, which " +
      "lengthens how long it stays retrievable as it ages, and strengthens the edges between the given ids. " +
      "Use it when a fact is RE-OBSERVED, not when it is merely useful: reinforcing on read makes a fact " +
      "permanent, which is the opposite of decay.",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: {
          type: "array",
          items: { type: "string" },
          description: "Facts that were confirmed. At least one is required.",
        },
      },
      required: ["node_ids"],
    },
    writes: true,
  },
  {
    name: "memory_rollback",
    description:
      "Revert a commit and every commit after it. Each write is a commit with a diff; rollback replays those " +
      "operations in reverse. " +
      "Call memory_rollback_preview first: this is destructive in the sense that a reverted write has to be " +
      "re-applied to come back. Nothing is deleted -- the rows are restored to their prior values.",
    inputSchema: {
      type: "object",
      properties: {
        commit_id: { type: "number", description: "Commit to revert from, inclusive." },
      },
      required: ["commit_id"],
    },
    writes: true,
  },
  {
    name: "memory_rollback_preview",
    description:
      "Show what memory_rollback would revert, without changing anything. Returns the commits that would be " +
      "affected and the exact row changes in the target commit. " +
      "A commit whose audit detail predates the current schema cannot be reverted precisely, and this tool " +
      "reports that rather than guessing.",
    inputSchema: {
      type: "object",
      properties: {
        commit_id: { type: "number", description: "Commit to preview reverting from, inclusive." },
      },
      required: ["commit_id"],
    },
    writes: false,
  },
];

/** The full list a client sees: core, maintenance, then the deprecated names. */
export const ALL_TOOLS: ToolDefinition[] = [...CORE_TOOLS, ...MAINTENANCE_TOOLS, ...LEGACY_TOOLS];

/** Whether a tool mutates the store, so a read-only connection can filter the list. */
export function isWriteTool(name: string): boolean {
  return ALL_TOOLS.find((tool) => tool.name === name)?.writes ?? false;
}

/**
 * Resolve any tool name to the core tool that implements it.
 *
 * Returns null for an unknown name, so the caller answers with an error rather than silently doing nothing.
 */
export function resolveTool(name: string): { core: string; legacy: boolean } | null {
  if (CORE_TOOLS.some((tool) => tool.name === name)) return { core: name, legacy: false };
  const alias = LEGACY_TOOLS.find((tool) => tool.name === name);
  if (alias) return { core: alias.forwardsTo, legacy: true };
  return null;
}

/** Register the tool list on a server, honouring read-only mode. */
export function registerToolList(
  server: Server,
  listToolsRequestSchema: unknown,
  handler: (request: unknown) => Promise<{ tools: ToolDefinition[] }>,
  readOnly: boolean,
): void {
  void server;
  void listToolsRequestSchema;
  void handler;
  void readOnly;
  // The registration itself lives in server.ts, which owns the SDK transport. This module owns the
  // catalogue and the mapping; keeping them apart is what lets the catalogue be tested without a transport.
}
