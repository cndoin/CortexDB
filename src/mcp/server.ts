#!/usr/bin/env node
/**
 * CortexDB MCP server.
 *
 * A stdio Model Context Protocol server, so any MCP client (Claude Code, Codex, DSH, a
 * custom agent) can use CortexDB as its memory layer.
 *
 * THE TOOL DESCRIPTIONS SAY WHAT THE ENGINE CANNOT DO. That is unusual and deliberate: an
 * agent will call `memory_reinforce` after a task it believes succeeded, and if the
 * description implied the engine verifies success, the agent would reinforce garbage
 * confidently. Stating the boundary in the schema is the only place an agent reliably
 * reads it.
 */

import { resolve } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { databasePath } from "../storage/location.js";
import { MemoryService } from "../storage/service.js";
import { loadNeuralEmbedder } from "../engine/embedder.js";
import { EDGE_KINDS } from "../engine/types.js";
import { BUILTIN_GUARDRAILS, verifyAction, type GuardrailRule } from "../engine/guardrails.js";
import { detectFactConflicts } from "../engine/conflict.js";
import { evaluatePolicy, rulesFromMemories } from "../engine/policy.js";
import { ALL_TOOLS } from "./tools.js";

const DB_PATH = databasePath("./data/cortexdb.db");

const readOnly = process.env.CORTEXDB_READ_ONLY === "1";
const service = new MemoryService({
  dbPath: DB_PATH,
  readonly: readOnly,
  config: { seedMode: process.env.CORTEXDB_HYBRID === "1" ? "hybrid" : "blended" },
});

let modelReady: Promise<unknown> | undefined;

function prepareModel(): Promise<unknown> | undefined {
  if (readOnly || process.env.CORTEXDB_NEURAL !== "1") return undefined;
  modelReady ??= loadNeuralEmbedder({
    cacheDir: process.env.CORTEXDB_MODEL_DIR,
    allowRemote: false,
  }).then((embedder) => service.useEmbedder(embedder)).catch((error) => {
    modelReady = undefined;
    throw error;
  });
  return modelReady;
}

let tokenizerReady: Promise<(text: string) => number> | undefined;

function prepareTokenizer(): Promise<(text: string) => number> | undefined {
  const path = process.env.CORTEXDB_TOKENIZER_PATH;
  if (!path) return undefined;
  tokenizerReady ??= import("@huggingface/transformers")
    .then(async ({ AutoTokenizer }) => {
      const tokenizer = await AutoTokenizer.from_pretrained(resolve(path), { local_files_only: true });
      return (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;
    })
    .catch((error) => {
      tokenizerReady = undefined;
      throw error;
    });
  return tokenizerReady;
}

const server = new Server(
  { name: "cortexdb", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

/**
 * Tool catalogue.
 *
 * Every description explicitly names the limit of what the tool knows, because an agent
 * reading a confident description will over-trust the result.
 */
const TOOLS = [
  {
    name: "memory_upsert",
    description:
      "Store a fact. Pass `replaces` with the ids of facts this one supersedes: they are " +
      "invalidated (kept, never deleted) and a REPLACED_BY edge is created so later queries " +
      "using the OLD vocabulary still resolve to this new fact. " +
      "Agent writes are recorded as AI_INFERRED. Confirm trusted facts at a user-controlled entry point.",
    inputSchema: {
      type: "object" as const,
      properties: {
        content: { type: "string", description: "The fact, as a single clear sentence." },
        request_id: { type: "string", description: "Reuse the same key when retrying this write." },
        source: {
          type: "string",
          enum: ["USER_STATED", "AI_INFERRED"],
          description:
            "Legacy field kept for client compatibility. Agent writes use AI_INFERRED.",
        },
        is_guardrail: {
          type: "boolean",
          description:
            "True for a learned rule that must survive noise and get a retrieval boost. Use " +
            "sparingly: a guardrail competes with facts for the context budget.",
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
              kind: { type: "string", enum: EDGE_KINDS },
            },
            required: ["to", "kind"],
          },
          description: "Causal links to existing facts.",
        },
        topic: { type: "string", description: "Free-form grouping label." },
        session_id: { type: "string", description: "Which session this came from." },
      },
      required: ["content"],
    },
  },
  {
    name: "memory_record_causal",
    description:
      "Link two existing facts with a typed causal edge. CAUSED_BY and SUPPORTS have phi 1.0; " +
      "CONSTRAINED_BY 1.5; REPLACED_BY 2.0. Use CONSTRAINED_BY for a hard requirement and " +
      "REPLACED_BY only when the target genuinely supersedes the source.",
    inputSchema: {
      type: "object" as const,
      properties: {
        from: { type: "string", description: "Source fact id." },
        to: { type: "string", description: "Target fact id." },
        kind: { type: "string", enum: EDGE_KINDS },
      },
      required: ["from", "to", "kind"],
    },
  },
  {
    name: "memory_compile_context",
    description:
      "Retrieve the memories relevant to a query and pack them into an XML fragment that " +
      "fits strictly within `max_tokens`. Guardrails are reserved space before facts. " +
      "If memories did not fit, the output contains an <OMITTED> element -- read it: it " +
      "means the answer may be incomplete. " +
      "Token counts are ESTIMATED without a real tokenizer, and deliberately over-estimate " +
      "for Latin text.",
    inputSchema: {
      type: "object" as const,
      properties: {
        query: { type: "string", description: "What you need to remember about." },
        max_tokens: {
          type: "number",
          description: "Hard ceiling for the returned fragment. Default 800.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_reinforce",
    description:
      "Reward memories that proved useful: raises validation_count (slowing their decay) and " +
      "strengthens edges between them. Call this ONLY after the task VERIFIABLY succeeded. " +
      "The engine cannot tell a success from an agent's belief that it succeeded, so calling " +
      "this on a wrong answer entrenches the wrong answer.",
    inputSchema: {
      type: "object" as const,
      properties: {
        node_ids: {
          type: "array",
          items: { type: "string" },
          description: "Ids of the memories that were actually used and proven right.",
        },
      },
      required: ["node_ids"],
    },
  },
  {
    name: "memory_rollback",
    description:
      "Undo every commit after and including `commit_id`, restoring the database to the state " +
      "just before that commit. This is exact: rollback replays the recorded operations in " +
      "reverse. Use `memory_log` first to find the right id. There is no redo.",
    inputSchema: {
      type: "object" as const,
      properties: {
        commit_id: { type: "number", description: "Commit id from memory_log." },
      },
      required: ["commit_id"],
    },
  },
  {
    name: "memory_log",
    description:
      "List recent commits, newest first, with their ids and operation counts. Use this to " +
      "find the commit id for memory_rollback.",
    inputSchema: {
      type: "object" as const,
      properties: {
        limit: { type: "number", description: "How many commits. Default 20." },
      },
    },
  },
  {
    name: "memory_rollback_preview",
    description:
      "Show what memory_rollback WOULD change, without changing anything. Use this before " +
      "rolling back anything you are not certain about.",
    inputSchema: {
      type: "object" as const,
      properties: {
        commit_id: { type: "number" },
      },
      required: ["commit_id"],
    },
  },
  {
    name: "memory_verify_action",
    description:
      "Deterministically check a proposed command or code snippet against stored guardrails " +
      "BEFORE running it. Returns PASS, WARN or BLOCKED with the exact rule and the exact " +
      "matched text that fired. " +
      "READ `enforced` BEFORE TREATING PASS AS APPROVAL: when it is false, no stored rule " +
      "could be expressed as a pattern, so PASS means 'nothing was checked', not 'this is " +
      "safe'. " +
      "This is a regex interlock over rules that have patterns -- it cannot reason about " +
      "intent, and a rule stored as prose alone is not enforced.",
    inputSchema: {
      type: "object" as const,
      properties: {
        proposed_code_or_command: {
          type: "string",
          description: "The exact command or snippet you are about to run.",
        },
        context_query: {
          type: "string",
          description:
            "What you are trying to accomplish, in words. Used to retrieve the relevant " +
            "guardrails; omit to check against every stored rule.",
        },
      },
      required: ["proposed_code_or_command"],
    },
  },
];

const writeTools = new Set([
  "memory_upsert", "memory_record_causal", "memory_reinforce", "memory_rollback", "memory_record",
]);

/**
 * Legacy name -> core tool.
 *
 * Kept as a data table rather than a chain of `if (name === ...)` so a reader can see the whole
 * compatibility surface at once, and so `tools.ts` and this map cannot drift apart without one of them
 * failing a test.
 */
const LEGACY_ALIASES = {
  memory_upsert: "memory_record",
  memory_compile_context: "memory_recall",
  memory_verify_action: "memory_check_action",
  memory_log: "memory_history",
} as const;

/**
 * Translate a legacy payload into the core tool's shape.
 *
 * Only the fields that differ are renamed: `memory_compile_context` used `query`/`max_tokens` and
 * `memory_recall` uses the same, but `memory_verify_action` used `proposed_code_or_command` and
 * `memory_check_action` uses `action`. The mapping is explicit so a client that omits a field gets a clear
 * error rather than a silently empty query.
 */
function remapLegacy(name: string, input: Record<string, unknown>): Record<string, unknown> {
  switch (name) {
    case "memory_verify_action":
      return {
        ...input,
        action: input.proposed_code_or_command ?? input.action ?? "",
      };
    case "memory_compile_context":
      return {
        ...input,
        query: input.query ?? "",
        max_tokens: input.max_tokens ?? 800,
      };
    default:
      return input;
  }
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  // The catalogue lives in tools.ts so it can be tested without a transport. Legacy names are listed after
  // the core ones and each forwards to a core tool; see tools.ts for the mapping and for why two
  // implementations would be a mistake.
  tools: readOnly ? ALL_TOOLS.filter((tool) => !tool.writes) : ALL_TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name: requestedName, arguments: args } = request.params;
  const rawInput = (args ?? {}) as Record<string, unknown>;

  const ok = (payload: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  });

  const fail = (message: string) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
    isError: true,
  });

  // A LEGACY NAME IS TRANSLATED BEFORE THE SWITCH, once, so the dispatch below has exactly eight cases and
  // every one of them is a real capability. `memory_record_causal` is the exception: its old signature took
  // (from, to, kind) rather than a fact, so translating it into `memory_record` would mean recording a
  // second fact. It creates the edge directly instead, and the tool description says it is deprecated.
  let name = requestedName;
  let payload = rawInput;

  const alias = LEGACY_ALIASES[requestedName as keyof typeof LEGACY_ALIASES] as string | undefined;
  if (alias) {
    if (requestedName === "memory_record_causal") {
      try {
        if (readOnly) return fail("This CortexDB connection is read-only");
        return ok(
          service.recordCausal(
            String(rawInput.from ?? ""),
            String(rawInput.to ?? ""),
            String(rawInput.kind ?? "") as (typeof EDGE_KINDS)[number],
          ),
        );
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    }
    name = alias;
    payload = remapLegacy(requestedName, rawInput);
  }

  const input = payload;

  try {
    if (readOnly && writeTools.has(name)) return fail("This CortexDB connection is read-only");
    switch (name) {
      case "memory_reinforce": {
        const ids = Array.isArray(input.node_ids) ? input.node_ids.map(String) : [];
        if (ids.length === 0) return fail("node_ids is required");
        return ok(service.reinforceNodes(ids));
      }

      case "memory_rollback": {
        const commitId = Number(input.commit_id);
        if (!Number.isInteger(commitId)) return fail("commit_id must be an integer");
        return ok(service.rollback(commitId));
      }

      case "memory_rollback_preview": {
        const commitId = Number(input.commit_id);
        if (!Number.isInteger(commitId)) return fail("commit_id must be an integer");

        const { affected, diff } = service.store.db.transaction(() => ({
          affected: service.store.rollbackCandidates(commitId),
          diff: service.diff(commitId),
        }))();

        return ok({
          would_revert_commits: affected.length,
          commits: affected.map((entry) => ({ id: entry.id, message: entry.message })),
          changes_in_target_commit: diff.changes,
          note: "Nothing was changed. Rollback replays these operations in reverse.",
        });
      }

      // ---------------------------------------------------------------- V2 core tools
      //
      // Each of these is the capability, not the implementation. The legacy names below still work and
      // forward here; see src/mcp/tools.ts for the mapping and for why keeping two implementations would be
      // a mistake.

      case "memory_record": {
        const result = service.upsert({
          content: String(input.content ?? ""),
          request_id: input.request_id === undefined ? undefined : String(input.request_id),
          // An agent cannot upgrade its own write to USER_STATED. The tool schema does not offer `source`
          // for exactly this reason, and hard-coding it here means a client that sends one anyway is
          // ignored rather than trusted.
          source: "AI_INFERRED",
          is_guardrail: Boolean(input.is_guardrail),
          replaces: Array.isArray(input.replaces) ? input.replaces.map(String) : [],
          links: Array.isArray(input.links)
            ? (input.links as { to: string; kind: string }[]).map((link) => ({
                to: String(link.to),
                kind: link.kind as (typeof EDGE_KINDS)[number],
              }))
            : [],
          topic: String(input.topic ?? ""),
          session_id: String(input.session_id ?? ""),
          valid_from: input.valid_from === undefined ? undefined : String(input.valid_from),
        });

        return ok({
          id: result.node.id,
          content: result.node.content,
          valid_from: result.node.valid_from,
          superseded: result.superseded,
          source: result.node.source_authority,
          commit: result.commit,
        });
      }

      case "memory_recall": {
        const query = String(input.query ?? "");
        if (query.trim().length === 0) return fail("query is required");

        const maxTokens = Number(input.max_tokens ?? 800);
        const topK = Number(input.top_k ?? 20);
        const [, countTokens] = await Promise.all([prepareModel(), prepareTokenizer()]);
        const now = input.as_of === undefined ? undefined : Date.parse(String(input.as_of));
        if (input.as_of !== undefined && !Number.isFinite(now)) return fail("as_of must be an ISO-8601 instant");

        const useRouter = input.route === undefined ? true : Boolean(input.route);
        const budget = {
          maxTokens: Number.isFinite(maxTokens) ? Math.max(1, maxTokens) : 800,
          countTokens,
          tokenizerName: countTokens ? "model tokenizer" : undefined,
        };
        const routedOptions = {
          ...budget,
          now,
          topK: Number.isFinite(topK) ? topK : 20,
          latencyBudgetMs:
            input.latency_budget_ms === undefined ? undefined : Number(input.latency_budget_ms),
        };

        // Only the routed call carries a plan, so the two are computed separately and the plan is read from
        // the routed result rather than probed on a union. `useRouter && "plan" in compiled` did not narrow,
        // because the compiler's own `plan` key on the un-routed type is not guaranteed absent.
        const routed = useRouter ? service.compileRouteForResponse(query, routedOptions) : null;
        const compiled = routed ?? service.compileForResponse(query, routedOptions);

        return ok({
          context: compiled.text,
          max_tokens: compiled.maxTokens,
          response_tokens: compiled.responseTokens,
          tokenizer: compiled.tokenizer,
          // The verdict is the first field a caller should read: INFEASIBLE means the budget could not hold
          // the rules that apply, which is a budget problem rather than an answer.
          verdict: compiled.verdict,
          deficit: compiled.deficit > 0 ? compiled.deficit : undefined,
          omitted_count: compiled.omitted.length,
          omitted: compiled.omitted.map((entry) => ({ id: entry.id, reason: entry.reason })),
          deduplicated_count: compiled.deduplicated.length,
          adjustments: compiled.adjustments,
          blocks: compiled.blocks,
          route: routed
            ? {
                intent: routed.plan.intent,
                confidence: Number(routed.plan.confidence.toFixed(2)),
                paths: routed.plan.paths.map((path) => path.path),
                reasons: routed.plan.reasons,
              }
            : undefined,
        });
      }

      case "memory_related": {
        const id = String(input.id ?? "");
        if (!id) return fail("id is required");
        if (!service.indexed.nodes.has(id)) return fail(`no such fact: ${id}`);

        const direction = String(input.direction ?? "out");
        if (!["out", "in", "both"].includes(direction)) return fail("direction must be out, in or both");

        const kinds = Array.isArray(input.kinds)
          ? (input.kinds.map(String) as (typeof EDGE_KINDS)[number][])
          : undefined;
        if (kinds && kinds.some((kind) => !EDGE_KINDS.includes(kind))) {
          return fail(`kinds must be drawn from ${EDGE_KINDS.join(", ")}`);
        }

        const result = service.related(id, {
          direction: direction as "out" | "in" | "both",
          depth: input.depth === undefined ? 2 : Number(input.depth),
          kinds,
        });

        return ok({
          ...result,
          // Said in the payload as well as the description: an agent that reads only the JSON must see why
          // the list might be shorter than the graph.
          interpretation:
            result.nodes.length === 0
              ? "No edge reached another fact within the requested depth and kinds. That is not evidence that no relationship exists: an indirect call the engine cannot resolve is absent from a static walk."
              : result.truncated
                ? `Stopped at the depth cap with facts still reachable. Ask again with a larger depth if the far side matters.`
                : `Reached ${result.nodes.length} fact(s).`,
        });
      }

      case "memory_timeline": {
        const now = Date.now();
        const id = input.id === undefined ? undefined : String(input.id);

        if (id) {
          const history = service.history(id, { now, followReplacements: false });
          return ok({ id, versions: history });
        }

        const topic = input.topic === undefined ? undefined : String(input.topic);
        const from = input.from === undefined ? undefined : Date.parse(String(input.from));
        const to = input.to === undefined ? undefined : Date.parse(String(input.to));
        if (input.from !== undefined && !Number.isFinite(from)) return fail("from must be an ISO-8601 instant");
        if (input.to !== undefined && !Number.isFinite(to)) return fail("to must be an ISO-8601 instant");

        const chains = topic
          ? service.topicTimelines({ now, topic })
          : service.topicTimelines({ now });

        // Filtering on valid time, not recorded time: the question "what was true between these instants"
        // is about the world, and the record clock answers a different question.
        const filtered =
          from === undefined && to === undefined
            ? chains
            : Object.fromEntries(
                Object.entries(chains).map(([key, entries]) => [
                  key,
                  entries.filter((entry) => {
                    const start = Date.parse(entry.valid_from);
                    const end = entry.valid_to === null ? Number.POSITIVE_INFINITY : Date.parse(entry.valid_to);
                    if (from !== undefined && end <= from) return false;
                    if (to !== undefined && start >= to) return false;
                    return true;
                  }),
                ]),
              );

        return ok({ topic: topic ?? null, from: input.from ?? null, to: input.to ?? null, chains: filtered });
      }

      case "memory_conflicts": {
        const now = input.as_of === undefined ? Date.now() : Date.parse(String(input.as_of));
        if (!Number.isFinite(now)) return fail("as_of must be an ISO-8601 instant");

        const topic = input.topic === undefined ? undefined : String(input.topic);
        const report = detectFactConflicts(
          service
            .allNodesAsNodes()
            .filter((node) => topic === undefined || node.topic === topic),
          now,
        );

        const minimum = String(input.severity ?? "all");
        const order: Record<string, number> = { critical: 0, warning: 1, info: 2, all: 3 };
        if (!(minimum in order)) return fail("severity must be critical, warning, info or all");
        const conflicts =
          minimum === "all"
            ? report.conflicts
            : report.conflicts.filter((conflict) => order[conflict.severity] <= order[minimum]);

        return ok({
          conflicts,
          counts: report.counts,
          undecided_pairs: report.undecided.length,
          // A clean conflict report is not a clean corpus: the extractor cannot parse everything, and the
          // nodes it could not read are listed rather than dropped.
          unparsed_count: report.unparsed.length,
          unparsed: report.unparsed.slice(0, 50),
          examined: report.examined,
          interpretation:
            report.conflicts.length === 0
              ? report.unparsed.length > 0
                ? `No conflict was detected, but ${report.unparsed.length} of ${report.examined} facts yielded no assertion. A clean report here does not mean a consistent store.`
                : "No conflict detected among the facts the extractor could read."
              : `${report.counts.critical} critical, ${report.counts.warning} warning, ${report.counts.info} informational. Nothing has been resolved: each suggestion is a proposal.`,
        });
      }

      case "memory_check_action": {
        const action = String(input.action ?? "");
        if (action.trim().length === 0) return fail("action is required");

        const now = Date.now();
        const principal = input.principal === undefined ? undefined : String(input.principal);
        const project = input.project === undefined ? undefined : String(input.project);
        const environment = input.environment === undefined ? undefined : String(input.environment);

        // The full rule set, not a retrieved subset. `memory_verify_action` used to take a context query and
        // search for rules, which meant a rule that did not rank was not applied -- the failure this whole
        // module exists to remove.
        const builtinIds = new Set(BUILTIN_GUARDRAILS.map((rule) => rule.id));
        const stored = rulesFromMemories(
          [...service.indexed.nodes.values()].filter((node) => !builtinIds.has(node.id)),
          now,
        );

        const decision = evaluatePolicy(
          { action, principal, project, environment, now },
          [
            ...BUILTIN_GUARDRAILS.map((rule) => ({ ...rule, effect: "block" as const })),
            ...stored,
          ],
        );

        return ok({
          verdict: decision.verdict,
          // Stated in the payload, not only in the description: an agent that reads the JSON and stops
          // there must still see what UNDECIDED means.
          interpretation:
            decision.verdict === "DENY"
              ? "Do not run this. The fired rules name the violation and the matched text."
              : decision.verdict === "REQUIRE_CONFIRMATION"
                ? "A human must confirm this exact action. The token is bound to it: a token issued for one action cannot authorise another."
                : decision.verdict === "UNDECIDED"
                  ? "NOT approved. A rule that could have prevented this action could not be evaluated mechanically."
                  : "No applicable rule fired. This is the absence of a match, not a proof of safety.",
          summary: decision.summary,
          confirmation: decision.confirmation,
          fired: decision.fired,
          applicable: decision.applicable,
          skipped: decision.skipped,
          evaluated: decision.evaluated,
          action,
          principal: principal ?? null,
          project: project ?? null,
          environment: environment ?? null,
        });
      }

      case "memory_history": {
        const limit = Number(input.limit ?? 20);
        if (!Number.isFinite(limit)) return fail("limit must be a number");
        const since = input.since === undefined ? undefined : Date.parse(String(input.since));
        if (input.since !== undefined && !Number.isFinite(since)) return fail("since must be an ISO-8601 instant");

        const commits = service.log(Math.min(200, Math.max(1, Math.trunc(limit))));
        const filtered =
          since === undefined
            ? commits
            : commits.filter((commit) => {
                const at = Date.parse(String((commit as { created_at?: string }).created_at ?? ""));
                return Number.isFinite(at) && at >= since;
              });

        return ok({ commits: filtered, since: input.since ?? null });
      }

      case "memory_stats": {
        const stats = service.stats() as Record<string, unknown>;
        if (!input.topics) return ok(stats);

        const byTopic: Record<string, number> = {};
        for (const node of service.indexed.nodes.values()) {
          byTopic[node.topic || "(none)"] = (byTopic[node.topic || "(none)"] ?? 0) + 1;
        }
        return ok({ ...stats, by_topic: byTopic });
      }

      default:
        return fail(`unknown tool: ${name}`);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // stdout is the protocol channel: a stray console.log here corrupts the MCP stream.
  // Diagnostics go to stderr, where the client can log them without breaking framing.
  process.stderr.write(`cortexdb mcp server ready (db: ${DB_PATH})\n`);
}

main().catch((error) => {
  process.stderr.write(`cortexdb mcp failed: ${error}\n`);
  process.exit(1);
});
