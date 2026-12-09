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
  "memory_upsert", "memory_record_causal", "memory_reinforce", "memory_rollback",
]);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: readOnly ? TOOLS.filter((tool) => !writeTools.has(tool.name)) : TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const input = (args ?? {}) as Record<string, unknown>;

  const ok = (payload: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  });

  const fail = (message: string) => ({
    content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
    isError: true,
  });

  try {
    if (readOnly && writeTools.has(name)) return fail("This CortexDB connection is read-only");
    switch (name) {
      case "memory_upsert": {
        const result = service.upsert({
          content: String(input.content ?? ""),
          request_id: input.request_id === undefined ? undefined : String(input.request_id),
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
        });

        return ok({
          id: result.node.id,
          content: result.node.content,
          superseded: result.superseded,
          source: result.node.source_authority,
          commit: result.commit,
        });
      }

      case "memory_record_causal": {
        const result = service.recordCausal(
          String(input.from ?? ""),
          String(input.to ?? ""),
          String(input.kind ?? "") as (typeof EDGE_KINDS)[number]
        );
        return ok(result);
      }

      case "memory_compile_context": {
        const query = String(input.query ?? "");
        const maxTokens = Number(input.max_tokens ?? 800);

        const [, countTokens] = await Promise.all([prepareModel(), prepareTokenizer()]);
        const compiled = await service.compileContextAsync(query, {
          maxTokens: Number.isFinite(maxTokens) ? maxTokens : 800,
          countTokens,
        });

        return ok({
          context: compiled.text,
          tokens: compiled.tokens,
          max_tokens: compiled.maxTokens,
          token_count_mode: countTokens ? "tokenizer" : "estimated",
          // Surfaced prominently because a silent omission is the failure mode that
          // matters: an agent that does not read this will answer from partial context.
          omitted_count: compiled.omitted.length,
          omitted: compiled.omitted.map((entry) => ({ id: entry.id, content: entry.content })),
          deduplicated_count: compiled.deduplicated.length,
          memories_used: compiled.blocks.flatMap((block) =>
            block.items.map((item) => ({ id: item.id, block: block.kind }))
          ),
        });
      }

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

      case "memory_log": {
        const limit = Number(input.limit ?? 20);
        return ok({ commits: service.log(Number.isFinite(limit) ? limit : 20) });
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

      case "memory_verify_action": {
        const action = String(input.proposed_code_or_command ?? "");
        const contextQuery = String(input.context_query ?? "").trim();

        const now = Date.now();
        const nodes = contextQuery
          ? service.query(contextQuery, { topK: 20, now }).ranked.map((entry) => entry.node)
          : [...service.indexed.nodes.values()];
        const builtinIds = new Set(BUILTIN_GUARDRAILS.map((rule) => rule.id));
        const stored: GuardrailRule[] = nodes
          .filter((node) =>
            node.is_guardrail && node.invalidated_at === null &&
            Date.parse(node.valid_from) <= now && !builtinIds.has(node.id)
          )
          .map((node) => ({ id: node.id, text: node.content, severity: "warn" }));
        const rules = [...BUILTIN_GUARDRAILS, ...stored];

        const result = verifyAction(action, rules);

        return ok({
          verdict: result.verdict,
          enforced: result.enforced,
          // Stated in the payload, not only in the tool description: an agent that reads
          // the JSON and stops there must still see this.
          interpretation:
            result.verdict === "BLOCKED"
              ? "Do not run this. The violations name the rule and the exact matched text."
              : result.enforced
                ? "No enforceable rule fired. This is not a safety proof, only the absence of a pattern match."
                : "No rule could be enforced mechanically. PASS here means nothing was checked.",
          violations: result.violations,
          notices: result.notices,
          evaluated: result.evaluated,
          action,
          context_query: contextQuery || null,
          rules_checked: rules.length,
          enforceable_rules: rules.filter(
            (rule) => rule.antiPattern !== undefined || rule.requiredPattern !== undefined
          ).length,
        });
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
