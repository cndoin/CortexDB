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

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { MemoryService } from "../storage/service.js";
import { EDGE_KINDS } from "../engine/types.js";

const DB_PATH = process.env.CORTEXDB_PATH ?? "./data/cortexdb.db";

const service = new MemoryService({ dbPath: DB_PATH });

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
      "IMPORTANT: nothing verifies the content is true. `source: USER_STATED` should only be " +
      "used for something the user actually said in this conversation.",
    inputSchema: {
      type: "object" as const,
      properties: {
        content: { type: "string", description: "The fact, as a single clear sentence." },
        source: {
          type: "string",
          enum: ["USER_STATED", "AI_INFERRED"],
          description:
            "USER_STATED = 1.0 authority, decays slower. AI_INFERRED = 0.6. Default AI_INFERRED.",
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
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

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
    switch (name) {
      case "memory_upsert": {
        const result = service.upsert({
          content: String(input.content ?? ""),
          source: input.source === "USER_STATED" ? "USER_STATED" : "AI_INFERRED",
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

        const compiled = service.compileContext(query, {
          maxTokens: Number.isFinite(maxTokens) ? maxTokens : 800,
        });

        return ok({
          context: compiled.text,
          tokens: compiled.tokens,
          max_tokens: compiled.maxTokens,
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

        const diff = service.diff(commitId);
        const log = service.log(200);
        const affected = log.filter((entry) => entry.id >= commitId);

        return ok({
          would_revert_commits: affected.length,
          commits: affected.map((entry) => ({ id: entry.id, message: entry.message })),
          changes_in_target_commit: diff.changes,
          note: "Nothing was changed. Rollback replays these operations in reverse.",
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
