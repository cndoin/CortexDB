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
import { httpOptionsFromEnv, startHttpTransport } from "./http.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { databasePath } from "../storage/location.js";
import { resolveEncryption, ENCRYPTION_IMPLIED_OPTIONS } from "../storage/encryption-policy.js";
import { MemoryService } from "../storage/service.js";
import { EDGE_KINDS } from "../engine/types.js";
import { BUILTIN_GUARDRAILS, verifyAction, type GuardrailRule } from "../engine/guardrails.js";
import { detectFactConflicts } from "../engine/conflict.js";
import { evaluatePolicy, rulesFromMemories } from "../engine/policy.js";
import { ALL_TOOLS, LEGACY_OP, resolveTool } from "./tools.js";
import { HANDLERS, normaliseInput } from "./handlers.js";
import {
  memoiseCounter,
  memoiseWithReset,
  loadLocalModel,
  readOnlyFromEnv,
  seedModeFromEnv,
  shouldPrepareModel,
} from "./bootstrap.js";

const DB_PATH = databasePath("./data/cortexdb.db");

const readOnly = readOnlyFromEnv(process.env);

// Encryption is opt-in per run: CORTEXDB_ENCRYPTION_KEY or CORTEXDB_KEY_FILE. Resolving it here rather than inside the
// service keeps the decision in one place, and keeps a key out of every module that constructs a service.
const encryption = resolveEncryption(DB_PATH, {
  requested: process.env.CORTEXDB_ENCRYPT === "1" || undefined,
  env: process.env,
});
// Written to stderr, never stdout: this runs over a stdio transport where stdout is the MCP protocol stream, and a log line
// there would corrupt it. It is also the only chance to tell a user where a newly created key went.
if (encryption.key !== undefined) process.stderr.write(`cortexdb: encryption ${encryption.created ? "enabled, key created" : "enabled"}: ${encryption.detail}\n`);

const service = new MemoryService({
  dbPath: DB_PATH,
  readonly: readOnly,
  encryptionKey: encryption.key,
  ...(encryption.seal ? ENCRYPTION_IMPLIED_OPTIONS : {}),
  config: { seedMode: seedModeFromEnv(process.env) },
});

// The startup decisions and the memoisation live in ./bootstrap.ts, so they can be tested without importing this module --
// importing it opens a database and installs signal handlers. See that file's header for the behaviour that was untested
// because it was unreachable from a test here.
const loadModelOnce = memoiseWithReset(() =>
  loadLocalModel(process.env).then((embedder) => service.useEmbedder(embedder)),
);

function prepareModel(): Promise<unknown> | undefined {
  if (!shouldPrepareModel(process.env, readOnly)) return undefined;
  return loadModelOnce();
}

const loadTokenizerOnce = memoiseCounter(() =>
  import("@huggingface/transformers").then(async ({ AutoTokenizer }) => {
    const tokenizer = await AutoTokenizer.from_pretrained(resolve(process.env.CORTEXDB_TOKENIZER_PATH!), {
      local_files_only: true,
    });
    return (text: string) => tokenizer.encode(text, { add_special_tokens: false }).length;
  }),
);

function prepareTokenizer(): Promise<(text: string) => number> | undefined {
  if (!process.env.CORTEXDB_TOKENIZER_PATH) return undefined;
  return loadTokenizerOnce();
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
  "memory_write", "memory_link", "memory_feedback", "memory_manage",
  "memory_upsert", "memory_record", "memory_record_causal", "memory_reinforce",
  "memory_rollback", "memory_reinforce",
]);

/**
 * Translate a legacy payload into the core tool's shape.
 *
 * Three kinds of difference, and they are not interchangeable:
 *
 *   RENAMED FIELD    `memory_verify_action` used `proposed_code_or_command`; `memory_verify` uses `action`.
 *   NEW OPERATION    `memory_related`, `memory_conflicts`, `memory_stats` and the rollbacks became
 *                    operations of `memory_manage`, so the payload gains an `op` it never carried. The table
 *                    lives in tools.ts beside the catalogue so the two cannot drift.
 *   FIXED OPERATION  `memory_log` becomes `memory_history` with `commits: true`, because the old tool only
 *                    ever returned the ledger.
 *
 * Doing this once before dispatch is what lets the switch below have exactly eight cases, each a real
 * capability. A client that omits a field gets a clear error rather than a silently empty query.
 */
function remapLegacy(name: string, input: Record<string, unknown>): Record<string, unknown> {
  // An operation-shaped alias gains its op, and any field the old schema named differently is renamed.
  const op = LEGACY_OP[name];
  if (op) return { ...input, op };

  switch (name) {
    case "memory_verify_action":
      return { ...input, action: input.proposed_code_or_command ?? input.action ?? "" };
    case "memory_compile_context":
      return { ...input, query: input.query ?? "", max_tokens: input.max_tokens ?? 800 };
    case "memory_log":
      return { ...input, commits: true };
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
  // every one of them is a real capability. `memory_record_causal` needs no special case any more: it is
  // declared with the `memory_link` schema and forwards normally, which is what the earlier version should
  // have done instead of inlining a special path.
  let name = requestedName;
  let payload = rawInput;

  const resolved = resolveTool(requestedName);
  if (resolved?.legacy) {
    name = resolved.core;
    payload = remapLegacy(requestedName, rawInput);
  }

  const input = payload;

  try {
    if (readOnly && writeTools.has(name)) return fail("This CortexDB connection is read-only");

    // THE DISPATCH IS A TABLE LOOKUP, not a switch. A switch invites a new tool to be added to the catalogue
    // and forgotten here, which surfaces as an unknown-tool error only when a user tries it. A table plus a
    // test that every catalogue entry has a handler makes that impossible.
    const handler = HANDLERS[name];
    if (!handler) return fail(`unknown tool: ${name}`);

    const [, countTokens] = await Promise.all([prepareModel(), prepareTokenizer()]);

    // THE SERVICE CLOCK IS PINNED PER REQUEST, and this is load-bearing rather than tidy.
    //
    // `now` was in the handler context but never reached the service, so the two disagreed about what time
    // it was. The visible symptom: `upsert` stamped `valid_from` with the wall clock, so a fact written during
    // a pinned run carried a timestamp the pinned run could not see, and a guardrail came back ALLOW from the
    // verifier while sitting in the store. Pinning here means every handler in a request agrees with the
    // service, and a test that fixes the clock gets reproducible output.
    const now = Date.now();
    service.pinClock(now);

    // Normalised before dispatch, so a null or array payload becomes a message about the request rather
    // than a TypeError naming a JavaScript property.
    const result = await handler(normaliseInput(input), {
      service,
      now,
      countTokens: countTokens ?? undefined,
    });
    return ok(result);
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
});

async function main() {
  // HTTP IS OPT-IN AND STDIO IS THE DEFAULT. A stdio server is spawned per client, which is what a desktop
  // agent expects; the HTTP transport exists for the case stdio cannot serve -- several agents sharing one store.
  const httpOptions = httpOptionsFromEnv();

  if (httpOptions) {
    // The factory returns the ALREADY-CONFIGURED server. Handlers close over the shared `service`, so each
    // session gets its own protocol instance over one store -- which is what makes cross-agent sharing work.
    const running = await startHttpTransport(() => server, httpOptions);
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        await running.close();
        service.close();
        process.exit(0);
      } catch (error) {
        process.stderr.write(`cortexdb mcp shutdown failed: ${error}\n`);
        process.exit(1);
      }
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());

    // Supervisors can send SIGTERM as soon as they see this line.
    // stderr, not stdout: a client that spawned this expecting stdio would read a URL on stdout as a protocol
    // frame and fail with a framing error rather than a configuration error.
    process.stderr.write(
      `cortexdb mcp server ready on http://${running.host}:${running.port}${running.path} ` +
        `(db: ${DB_PATH}, auth: ${running.token ? "bearer" : "none, loopback only"})\n`,
    );

    return;
  }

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
