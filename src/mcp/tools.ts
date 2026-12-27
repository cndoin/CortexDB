/**
 * The V2 MCP tool surface (module 16).
 *
 * EIGHT TOOLS, AND WHY THESE EIGHT.
 *
 * The list is not a description of the implementation; it is the loop an agent actually runs. An agent
 * searches before it acts, writes what it learned, asks for a context it can afford, walks the graph to
 * connect a new fact to what it already knows, reports whether the action worked, checks a proposed
 * action against policy, and occasionally looks at history or asks for maintenance. Those are eight
 * distinct capabilities, and every earlier tool list failed this test in one of two ways: it exposed
 * internals (`memory_log` was how you discovered what had happened) or it merged two capabilities that
 * need different budgets (`search` returning a compiled context meant a caller could not search
 * cheaply).
 *
 *   memory_search    rank facts for a query. Cheap, returns scores and an answerability verdict.
 *   memory_write     record a fact, optionally superseding others.
 *   memory_context   compile a token-budgeted context from a query.
 *   memory_history   what was true when, and what changed.
 *   memory_link      connect two facts with a typed edge.
 *   memory_feedback  report whether an action worked, so the store can learn.
 *   memory_verify    evaluate a proposed action against policy, before performing it.
 *   memory_manage    maintenance: stats, conflicts, graph walk, rollback.
 *
 * SEARCH AND CONTEXT ARE DELIBERATELY SEPARATE. They were one tool. Merging them made the cheap question
 * expensive -- a caller who wanted ten fact ids had to pay for a compiled, token-budgeted response -- and
 * it hid the distinction that matters most: `search` tells you what the store knows, `context` fits what
 * it knows into what you can afford. Those fail differently and a caller acts on them differently.
 *
 * EACH DESCRIPTION NAMES WHAT THE TOOL DOES NOT KNOW. An agent reading a confident description will
 * over-trust the result, so "context may omit facts that did not fit" and "verify cannot evaluate a prose
 * rule" live in the description rather than in a doc page nobody opens.
 *
 * COMPATIBILITY IS A TRANSLATION TABLE. Fifteen earlier names are declared and each forwards to a core
 * tool, with any field renaming applied once before dispatch. Keeping the old implementations alongside
 * the new ones would mean two behaviours to keep correct, which is how a compatibility layer becomes the
 * product.
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Tool } from "@modelcontextprotocol/server";
import { RETRIEVAL_MODES } from "../engine/router.js";
import { DENSE_INDEX_MODES } from "../engine/dense-index.js";
import { RATED_ROUTE_PATHS } from "../storage/route-feedback.js";

const retrievalModeSchema = {
  type: "string",
  enum: [...RETRIEVAL_MODES],
  description:
    "auto keeps the existing default. blended uses one TC-SynPPR solve. routed executes the adaptive plan and fuses candidates. " +
    "lexical, graph and semantic select an individual retrieval strategy; hybrid explicitly combines lexical, graph and available vectors.",
};

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Tool["inputSchema"] & { properties: NonNullable<Tool["inputSchema"]["properties"]> };
  /** True when the tool mutates the store, so a read-only connection can refuse it. */
  writes: boolean;
  /** Which core tool this one forwards to, when it is a legacy alias. */
  forwardsTo?: string;
}

const EDGE_KINDS = ["CAUSED_BY", "SUPPORTS", "CONSTRAINED_BY", "REPLACED_BY"] as const;

/** The eight core tools. Order is stable because it is what a client displays. */
export const CORE_TOOLS: ToolDefinition[] = [
  {
    name: "memory_search",
    description:
      "Rank the facts relevant to a query. Returns fact ids, scores and an answerability verdict. " +
      "This is the cheap question: it retrieves, it does not compile, so there is no token budget and no " +
      "evidence envelope. Use memory_context when the answer has to fit somewhere. " +
      "LIMITS: a fact superseded before `as_of` is not returned, by design -- if you need it, ask " +
      "memory_history. `answerability` can be INSUFFICIENT, which means the store cannot answer this as " +
      "asked and the top result is a coincidence rather than an answer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are trying to find out." },
        top_k: { type: "number", description: "How many facts. Defaults to 20." },
        topic: { type: "string", description: "Restrict retrieval to this exact topic in the active project." },
        session_id: { type: "string", description: "Restrict retrieval to this exact session in the active project." },
        use_feedback: { type: "boolean", description: "Apply the current project’s routing feedback in routed mode." },
        vector_index: {
          type: "string",
          enum: [...DENSE_INDEX_MODES],
          description: "Choose exact vector search or try an experimental approximate index. Requires a loaded encoder.",
        },
        as_of: {
          type: "string",
          description:
            "ISO-8601 instant to answer as of. Omit for now. A past instant returns what was true then, " +
            "including facts since superseded.",
        },
        mode: retrievalModeSchema,
        latency_budget_ms: {
          type: "number",
          description: "Estimated graph-work budget in milliseconds. Omit to keep the planned graph path.",
        },
      },
      required: ["query"],
    },
    writes: false,
  },
  {
    name: "memory_write",
    description:
      "Record a fact. Pass `replaces` with predecessor ids; replacement history is kept and REPLACED_BY edges are created for existing predecessors. " +
      "Use strict_replaces for an atomic correction of current open predecessors. Inspect replacement_outcomes; historical branches or missing IDs are not necessarily superseded. Each new fact is open-ended; to record historical validity, set valid_from " +
      "and close it by writing a later successor with replaces. Non-null valid_to is not accepted on write " +
      "(legacy callers may still pass null). " +
      "Writes from an agent are recorded as AI_INFERRED. This tool cannot upgrade a fact to USER_STATED: " +
      "only a user-controlled entry point can, which is why `source` is absent. " +
      "A fact that is a rule (is_guardrail) cannot be superseded -- invalidate it explicitly instead, " +
      "which is an auditable act.",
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
          description: "Ids of facts this one supersedes. Without strict_replaces, missing IDs or historical branches may not be superseded; inspect replacement_outcomes.",
        },
        strict_replaces: {
          type: "boolean",
          description: "Require all replacement targets to be open current memories; reject atomically if any is missing, inactive or already scheduled to close.",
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
            "True for a rule that must be enforced rather than merely retrieved. A guardrail is evaluated " +
            "by memory_verify and is never dropped from a context for being low-ranked.",
        },
        memory_type: {
          type: "string",
          enum: ["WORKING", "EPISODIC", "SEMANTIC", "PROCEDURAL", "CONSTRAINT", "PORTRAIT"],
          description:
            "Lifecycle profile. Omit to let the store classify from the text. Setting it overrides that, " +
            "and the type decides the decay half-life: CONSTRAINT never decays.",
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
    name: "memory_context",
    description:
      "Compile a context that fits a token budget, with the evidence for every memory in it. " +
      "Use max_result_tokens to cap the complete tool result including metadata and pagination. " +
      "LIMITS: facts that did not fit are reported in `omitted` with a count; a memory whose content was " +
      "shortened is marked `excerpt: true`; a response reporting verdict INFEASIBLE could not fit the " +
      "rules that apply to your request, which is a budget problem rather than an answer.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are trying to answer or do." },
        topic: { type: "string", description: "Keep project guardrails and restrict ordinary facts to this exact topic in the active project." },
        session_id: { type: "string", description: "Keep project guardrails and restrict ordinary facts to this exact session in the active project." },
        use_feedback: { type: "boolean", description: "Apply the current project’s routing feedback in routed mode." },
        vector_index: {
          type: "string",
          enum: [...DENSE_INDEX_MODES],
          description: "Choose exact vector search or try an experimental approximate index. Requires a loaded encoder.",
        },
        max_result_tokens: {
          type: "integer", minimum: 1,
          description: "Hard limit for a successful REST body or MCP tool result. Requires a tokenizer. Errors instead of dropping evidence.",
        },
        max_tokens: {
          type: "number",
          description: "Compiled context budget before route and paging metadata. Defaults to 800.",
        },
        top_k: { type: "number", description: "Candidate pool size before packing. Defaults to 20." },
        omitted_offset: {
          type: "integer", minimum: 0,
          description:
            "Start of the page of facts that did not fit the budget. Walk omitted_page.next_offset until it is null " +
            "to read everything under any ceiling. Defaults to 0.",
        },
        omitted_limit: {
          type: "integer", minimum: 1,
          description: "How many omitted facts one page carries. Defaults to 10.",
        },
        as_of: {
          type: "string",
          description: "ISO-8601 instant to answer as of. Omit for now.",
        },
        route: {
          type: "boolean",
          description:
            "Let the router choose the retrieval strategy. Defaults to true. The plan, with its reasons, " +
            "is returned so you can see what ran.",
        },
        mode: retrievalModeSchema,
        latency_budget_ms: {
          type: "number",
          description: "Estimated graph-work budget in milliseconds. Omit to keep the planned graph path.",
        },
      },
      required: ["query"],
    },
    writes: false,
  },
  {
    name: "memory_history",
    description:
      "What was true, and when; and what changed. Returns version chains with their validity intervals " +
      "and the instant each version was recorded, or the commit ledger. " +
      "TWO CLOCKS ARE REPORTED SEPARATELY: `valid_from`/`valid_to` say when a fact was TRUE in the world; " +
      "`recorded_at`/`invalidated_at` say when the store learned it. A retroactive correction has a recent " +
      "`recorded_at` and an older `valid_from`, and this tool is the only way to see that difference. " +
      "LIMITS: the commit ledger says what was recorded, not whether the recorded fact was true -- use " +
      "memory_manage with op=conflicts for that.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Fact id, to return its whole chain." },
        follow_replacements: { type: "boolean", description: "Follow successors of the selected memory ID." },
        topic: { type: "string", description: "Return every chain in this topic instead." },
        from: { type: "string", description: "ISO-8601 lower bound on valid time." },
        to: { type: "string", description: "ISO-8601 upper bound on valid time." },
        commits: {
          type: "boolean",
          description: "Return the commit ledger instead of version chains.",
        },
        limit: { type: "number", description: "How many commits. Defaults to 20, maximum 200." },
        since: { type: "string", description: "ISO-8601 lower bound on commit time." },
      },
    },
    writes: false,
  },
  {
    name: "memory_link",
    description:
      "Connect two facts with a typed causal edge. " +
      "Edge kinds carry different weight: CAUSED_BY and SUPPORTS 1.0, CONSTRAINED_BY 1.5, REPLACED_BY 2.0. " +
      "Use CONSTRAINED_BY for a hard requirement and REPLACED_BY only when the target genuinely supersedes " +
      "the source -- REPLACED_BY redirects the source's retrieval mass, so a wrong one hides the source. " +
      "LIMITS: this records the edge you assert. It does not discover relationships, and an edge already " +
      "present is reported as unchanged rather than duplicated.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Source fact id." },
        to: { type: "string", description: "Target fact id." },
        kind: { type: "string", enum: [...EDGE_KINDS], description: "Relationship type." },
        weight: {
          type: "number",
          description:
            "Override the kind's default weight. Omit in almost every case: the default encodes the " +
            "measurement that CONSTRAINED_BY outranks SUPPORTS.",
        },
      },
      required: ["from", "to", "kind"],
    },
    writes: true,
  },
  {
    name: "memory_feedback",
    description:
      "Report whether an action succeeded, so the store can reinforce or weaken what supported it. " +
      "This is the only write path that is about the fact's USEFULNESS rather than its truth. " +
      "LIMITS: reinforcement grows a fact's activity weight, which lengthens how long it stays " +
      "retrievable. Reinforce on RE-OBSERVATION, not on every read -- reinforcing on read makes a fact " +
      "permanent, which is the opposite of decay. Negative feedback lowers activity; it does not delete or " +
      "invalidate the fact, because a fact that led to a bad outcome may still be true.",
    inputSchema: {
      type: "object",
      properties: {
        node_ids: {
          type: "array",
          items: { type: "string" },
          description: "Facts that contributed to the outcome. At least one is required.",
        },
        outcome: {
          type: "string",
          enum: ["success", "failure"],
          description:
            "Defaults to success. `failure` lowers activity instead of raising it; it does not invalidate.",
        },
        note: {
          type: "string",
          description: "What happened, recorded in the commit message so a later audit can see why.",
        },
      },
      required: ["node_ids"],
    },
    writes: true,
  },
  {
    name: "memory_verify",
    description:
      "Evaluate a proposed action against the rules that apply to it, before performing it. " +
      "Returns ALLOW, DENY, REQUIRE_CONFIRMATION or UNDECIDED. " +
      "READ THE VERDICT CAREFULLY: UNDECIDED means a rule that could have prevented this action could not " +
      "be evaluated mechanically. It is NOT approval. REQUIRE_CONFIRMATION returns correlation metadata " +
      "bound to this exact action, principal, project and environment; the token is not an execution credential or " +
      "evidence of human approval. An external operator must independently approve before any execution. " +
      "This evaluates the FULL rule set, not a retrieved subset -- a rule that did not rank is still " +
      "applied.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description:
            "The action as you would perform it, including the command or the object it targets.",
        },
        environment: {
          type: "string",
          description:
            "production, staging, development. A rule scoped to one environment does not apply outside it.",
        },
        project: { type: "string", description: "Project or service slug the action targets." },
        principal: { type: "string", description: "Who is acting, so principal-scoped rules can bind." },
      },
      required: ["action"],
    },
    writes: false,
  },
  {
    name: "memory_manage",
    description:
      "Maintenance operations that are not part of the daily loop: statistics, conflict reports, graph " +
      "walks, and rollback. " +
      "`op=rollback` is destructive in the sense that a reverted write has to be re-applied to come back, " +
      "so call `op=rollback_preview` first. Nothing is ever deleted; rows are restored to prior values. " +
      "A commit whose audit detail predates the current schema cannot be reverted precisely, and the " +
      "preview reports that rather than guessing.",
    inputSchema: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: ["stats", "conflicts", "related", "rollback", "rollback_preview", "erase", "retention", "archive", "capture", "promote", "import-git", "import-docs", "route_feedback", "candidate_submit", "candidate_list", "candidate_review", "task_history", "entity_list", "entity_save"],
          description: "Which maintenance operation.",
        },
        id: { type: "string", description: "op=related selects a fact, op=candidate_review selects a submitted candidate." },
        content: { type: "string", description: "Candidate text for candidate_submit or the existing promote operation." },
        provenance: { type: "string", description: "Source label for a candidate." },
        task_id: { type: "string", description: "Shared UUID for candidate_submit and task_history. Use an opaque task ID." },
        task_stage: { type: "string", enum: ["plan", "outcome", "failure", "cause", "fix", "verification"] },
        runtime: { type: "object", additionalProperties: false, minProperties: 1,
          description: "Exact task constraints for candidate_submit or current runtime for task_history. Version requires engine.",
          properties: { os: { type: "string" }, arch: { type: "string" }, engine: { type: "string" }, version: { type: "string" } } },
        after_commit: { type: "integer", minimum: 0, description: "Cursor returned by task_history." },
        evidence: { type: "array", maxItems: 8, items: { type: "object", properties: {
          kind: { type: "string", enum: ["test", "commit", "user", "runtime"] },
          ref: { type: "string" }, at: { type: "string" },
        }, required: ["kind", "ref"] }, description: "Evidence references and their observation times." },
        state: { type: "string", enum: ["pending", "approved", "rejected"], description: "Filter the candidate review list." },
        after: { type: "string", description: "Page cursor from candidate_list." },
        decision: { type: "string", enum: ["approve", "reject"], description: "Administrative decision on a candidate." },
        query: { type: "string", description: "op=route_feedback: the original search query." },
        path: { type: "string", enum: [...RATED_ROUTE_PATHS], description: "op=route_feedback: the path being rated." },
        helpful: { type: "boolean", description: "op=route_feedback: whether this path helped answer the query." },
        request_id: { type: "string", description: "Unique UUID for a routing rating or candidate submission. Reuse it on retry." },
        direction: {
          type: "string",
          enum: ["out", "in", "both"],
          description: "op=related: which way to walk. Defaults to out.",
        },
        depth: { type: "number", description: "op=related: hop limit. Defaults to 2, maximum 6." },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...EDGE_KINDS] },
          description: "op=related: restrict to these edge kinds. Omit for all.",
        },
        topic: { type: "string", description: "op=conflicts: restrict to one topic." },
        revision: { type: "integer", minimum: 0, description: "Current entity_list revision required by entity_save." },
        entities: {
          type: "array", minItems: 0, maxItems: 100,
          description: "For conflicts, override the saved directory for one report. For entity_save, replace it. An empty array clears it. Each name must belong to one ID.",
          items: { type: "object", required: ["id", "aliases"], properties: {
            id: { type: "string", maxLength: 80 },
            aliases: { type: "array", maxItems: 32, items: { type: "string", maxLength: 128 } },
          } },
        },
        severity: {
          type: "string",
          enum: ["critical", "warning", "info", "all"],
          description: "op=conflicts: minimum severity. Defaults to all.",
        },
        as_of: { type: "string", description: "op=conflicts: ISO-8601 instant. Defaults to now." },
        commit_id: {
          type: "integer", minimum: 1,
          description: "op=rollback or op=rollback_preview: the commit to revert from, inclusive.",
        },
        topics: {
          type: "boolean",
          description: "op=stats: include a per-topic breakdown.",
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description:
            "op=erase: facts to erase permanently. Unlike invalidation this removes every copy in this " +
            "database, so it requires confirm: true. " +
            "op=archive: facts to hide from retrieval while keeping them readable. Unlike erase this is reversible: " +
            "pass archived: false to restore. A guardrail is never archived, because hiding a safety rule from retrieval " +
            "disables it. " +
            "op=import-git: extract candidate memories from a local git log. Nothing is written; promote a candidate " +
            "with op=promote. cwd, limit, range and paths narrow the read. " +
            "op=import-docs: extract candidate memories from files or directories (Markdown, text, source). Fenced code " +
            "is stripped first. Nothing is written; promote with op=promote. Pass dry_run: true to list what would be read.",
        },
        policy: {
          type: "string",
          description:
            "op=retention previews a policy. Use archive-idle:<ms>/archive/<topic> for reversible archiving " +
            "or erase-old:<ms>/erase/<topic> for permanent deletion review. Omit the final /<topic> for all topics. " +
            "Returns a PLAN only; nothing is deleted. Guardrails and facts whose validity is still open are never planned for removal.",
        },
        archived: {
          type: "boolean",
          description: "op=archive: true archives (default); false restores. Neither operation erases history.",
        },
        reason: { type: "string", description: "op=erase: optional reason for erasing the named facts." },
        include_chain: {
          type: "boolean",
          description:
            "op=erase: also erase versions these facts superseded. A predecessor can hold the sensitive " +
            "text, so set this when erasing a corrected fact.",
        },
        confirm: {
          type: "boolean",
          description:
            "op=erase: must be true. Erasure cannot be undone -- unlike invalidation, there is no history " +
            "left to restore.",
        },
      },
      required: ["op"],
    },
    writes: false,
  },
];

/**
 * Legacy names, each forwarded to a core tool.
 *
 * The mapping is deliberately explicit rather than a rename table, because several of these are not
 * renames. `memory_recall` to `memory_context` is a rename. `memory_related` to `memory_manage` with
 * `op=related` is a CHANGE OF SHAPE, and `remapLegacy` in server.ts supplies the field. `memory_compile_context`
 * to `memory_context` carries a change of CONTRACT (the budget now covers the whole response), which the
 * description states because a client relying on the old semantics would otherwise be surprised.
 */
export const LEGACY_TOOLS: (ToolDefinition & { forwardsTo: string })[] = [
  {
    name: "memory_upsert",
    description: "[deprecated: use memory_write] Record an open-ended fact. Non-null valid_to is not accepted; see memory_write for replacing a historical fact.",
    inputSchema: CORE_TOOLS[1].inputSchema,
    writes: true,
    forwardsTo: "memory_write",
  },
  {
    name: "memory_record",
    description: "[deprecated: use memory_write] Same open-ended write, earlier name. Non-null valid_to is not accepted.",
    inputSchema: CORE_TOOLS[1].inputSchema,
    writes: true,
    forwardsTo: "memory_write",
  },
  {
    name: "memory_record_causal",
    description: "[deprecated: use memory_link] Link two facts. Kept for compatibility.",
    inputSchema: CORE_TOOLS[4].inputSchema,
    writes: true,
    forwardsTo: "memory_link",
  },
  {
    name: "memory_recall",
    description: "[deprecated: use memory_context] Compile a budgeted context. Same behaviour, new name.",
    inputSchema: CORE_TOOLS[2].inputSchema,
    writes: false,
    forwardsTo: "memory_context",
  },
  {
    name: "memory_compile_context",
    description:
      "[deprecated: use memory_context] Use max_result_tokens for a whole response limit including pagination.",
    inputSchema: CORE_TOOLS[2].inputSchema,
    writes: false,
    forwardsTo: "memory_context",
  },
  {
    name: "memory_verify_action",
    description: "[deprecated: use memory_verify] Verify an action. Kept for compatibility.",
    inputSchema: CORE_TOOLS[6].inputSchema,
    writes: false,
    forwardsTo: "memory_verify",
  },
  {
    name: "memory_check_action",
    description: "[deprecated: use memory_verify] Same tool, earlier name.",
    inputSchema: CORE_TOOLS[6].inputSchema,
    writes: false,
    forwardsTo: "memory_verify",
  },
  {
    name: "memory_log",
    description: "[deprecated: use memory_history with commits=true] Recent commits.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many commits." },
        since: { type: "string", description: "ISO-8601 lower bound on commit time." },
      },
    },
    writes: false,
    forwardsTo: "memory_history",
  },
  {
    name: "memory_timeline",
    description: "[deprecated: use memory_history] What was true, and when. Same behaviour, new name.",
    inputSchema: CORE_TOOLS[3].inputSchema,
    writes: false,
    forwardsTo: "memory_history",
  },
  {
    name: "memory_related",
    description: "[deprecated: use memory_manage with op=related] Walk the graph from a fact.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Fact id to start from." },
        direction: { type: "string", enum: ["out", "in", "both"] },
        depth: { type: "number", description: "Hop limit. Defaults to 2, maximum 6." },
        kinds: { type: "array", items: { type: "string", enum: [...EDGE_KINDS] } },
      },
      required: ["id"],
    },
    writes: false,
    forwardsTo: "memory_manage",
  },
  {
    name: "memory_conflicts",
    description: "[deprecated: use memory_manage with op=conflicts] Report contradictory facts.",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        severity: { type: "string", enum: ["critical", "warning", "info", "all"] },
        as_of: { type: "string" },
      },
    },
    writes: false,
    forwardsTo: "memory_manage",
  },
  {
    name: "memory_stats",
    description: "[deprecated: use memory_manage with op=stats] What is in the store.",
    inputSchema: {
      type: "object",
      properties: { topics: { type: "boolean" } },
    },
    writes: false,
    forwardsTo: "memory_manage",
  },
  {
    name: "memory_reinforce",
    description: "[deprecated: use memory_feedback] Record that facts were confirmed again.",
    inputSchema: CORE_TOOLS[5].inputSchema,
    writes: true,
    forwardsTo: "memory_feedback",
  },
  {
    name: "memory_rollback",
    description: "[deprecated: use memory_manage with op=rollback] Revert a commit and those after it.",
    inputSchema: {
      type: "object",
      properties: { commit_id: { type: "integer", minimum: 1 } },
      required: ["commit_id"],
    },
    writes: true,
    forwardsTo: "memory_manage",
  },
  {
    name: "memory_rollback_preview",
    description: "[deprecated: use memory_manage with op=rollback_preview] Show what would be reverted.",
    inputSchema: {
      type: "object",
      properties: { commit_id: { type: "integer", minimum: 1 } },
      required: ["commit_id"],
    },
    writes: false,
    forwardsTo: "memory_manage",
  },
];

/** Discovery only. Calls still use resolveTool and the normal permission checks. */
export function advertisedTools<T extends { name: string }>(tools: T[]): T[] {
  if (process.env.CORTEXDB_TOOL_PROFILE !== "core") return tools;
  return tools.filter(({ name }) => CORE_TOOLS.some((core) => core.name === name));
}

/** The full list a client sees: core first, then the deprecated names. */
export const ALL_TOOLS: ToolDefinition[] = [...CORE_TOOLS, ...LEGACY_TOOLS];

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

/**
 * Which field a legacy alias must gain to fit its core tool's shape.
 *
 * `memory_related` and friends became operations of `memory_manage`, so forwarding needs an `op` the old
 * payload never carried. Keeping that mapping here rather than in server.ts means the catalogue and the
 * translation cannot drift apart without one of them failing a test.
 */
export const LEGACY_OP: Record<string, string> = {
  memory_related: "related",
  memory_conflicts: "conflicts",
  memory_stats: "stats",
  memory_rollback: "rollback",
  memory_rollback_preview: "rollback_preview",
};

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
