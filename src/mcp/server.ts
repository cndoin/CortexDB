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
import { Server as ModernServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { httpOptionsFromEnv, startHttpTransport } from "./http.js";
import { loadTenancy, permitsProjectTool, type ProjectGrant, type TenantAccess } from "./tenancy.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { databasePath } from "../storage/location.js";
import { resolveEncryption, ENCRYPTION_IMPLIED_OPTIONS } from "../storage/encryption-policy.js";
import { embeddingStorage } from "../storage/embedding-codec.js";
import { WorkQueue, workQueueFromEnv } from "./work-queue.js";
import { knownRejection } from "./error-response.js";
import type { OperationErrorInfo } from "./error-contract.js";
import { MemoryService } from "../storage/service.js";
import { EDGE_KINDS } from "../engine/types.js";
import { prepareTokenizer } from "../engine/local-tokenizer.js";
import { advertisedTools, ALL_TOOLS, LEGACY_OP, resolveTool } from "./tools.js";
import { HANDLERS, normaliseInput } from "./handlers.js";
import {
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
function openLegacyStore(): MemoryService {
  const encryption = resolveEncryption(DB_PATH, {
    requested: process.env.CORTEXDB_ENCRYPT === "1" || undefined,
    create: !readOnly,
    env: process.env,
  });
  if (encryption.key !== undefined) {
    process.stderr.write(`cortexdb: encryption ${encryption.created ? "enabled, key created" : "enabled"}: ${encryption.detail}\n`);
  }

  return new MemoryService({
    dbPath: DB_PATH,
    readonly: readOnly,
    embeddingStorage: embeddingStorage(process.env),
    encryptionKey: encryption.key,
    ...(encryption.seal ? ENCRYPTION_IMPLIED_OPTIONS : {}),
    config: { seedMode: seedModeFromEnv(process.env) },
  });
}

// The startup decisions and the memoisation live in ./bootstrap.ts, so they can be tested without importing this module --
// importing it opens a database and installs signal handlers. See that file's header for the behaviour that was untested
// because it was unreachable from a test here.
function legacyProvider(service: MemoryService): ServiceProvider {
  const prepareModel = memoiseWithReset(() =>
    loadLocalModel(process.env).then((embedder) => service.useEmbedder(embedder)),
  );
  return async () => {
    if (shouldPrepareModel(process.env, readOnly)) await prepareModel();
    return service;
  };
}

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
      "Store a fact. Pass `replaces` with predecessor ids; replacement history is kept and REPLACED_BY edges are created for existing predecessors. " +
      "Use strict_replaces for an atomic correction. Inspect replacement_outcomes for missing or historical targets. " +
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
      return { ...input, query: input.query ?? "", max_tokens: input.max_tokens === undefined ? 800 : input.max_tokens };
    case "memory_log":
      return { ...input, commits: true };
    default:
      return input;
  }
}

type ServiceProvider = (signal: AbortSignal) => Promise<MemoryService>;
type ProjectConnection = { tenancy: TenantAccess; grant: ProjectGrant };
const namedGroup = process.env.CORTEXDB_AGENT_GROUP;
const serverInfo = { name: namedGroup ? "cortexdb-group-"+namedGroup : "cortexdb", version: "0.1.0" };
const toolQueue = new WorkQueue(workQueueFromEnv());

function listTools(project?: ProjectConnection) {
  return { tools: advertisedTools(ALL_TOOLS).filter((tool) => {
    if (!project) return !readOnly || !tool.writes;
    return tool.name === "memory_manage" ||
      permitsProjectTool(project.grant.role, tool.forwardsTo ?? tool.name, { op: LEGACY_OP[tool.name] }, project.grant.requireReview);
  }).map(tool => {
    const scope = namedGroup ? `Memory project "${namedGroup}" only. ` : "";
    if (readOnly && tool.name === "memory_manage") {
      const properties = tool.inputSchema.properties;
      const operation = properties.op as {enum: string[]};
      const allowed = operation.enum.filter(op => permitsProjectTool("reader", tool.name, {op}));
      return {...tool, description: scope + "Read-only maintenance and previews. Allowed operations: " + allowed.join(", ") + ".",
        inputSchema: {...tool.inputSchema, properties: {...properties, op: {...operation, enum: allowed}}}};
    }
    if (readOnly || namedGroup)
      return {...tool, description: scope + (readOnly ? "Read-only. " : "") + tool.description};
    return tool;
  }) };
}

function createProtocolServer(getService: ServiceProvider, project?: ProjectConnection): Server {
  const server = new Server(serverInfo, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => listTools(project));
  server.setRequestHandler(CallToolRequestSchema, ({ params }, context) => handleTool(params, getService, context.signal, project));
  return server;
}

function createModernServer(getService: ServiceProvider, project?: ProjectConnection): ModernServer {
  const server = new ModernServer(serverInfo, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", () => listTools(project));
  server.setRequestHandler("tools/call", ({ params }, { mcpReq }) => handleTool(params, getService, mcpReq.signal, project));
  return server;
}

async function handleTool(
  { name: requestedName, arguments: args }: { name: string; arguments?: Record<string, unknown> },
  getService: ServiceProvider,
  cancellation: AbortSignal,
  project?: ProjectConnection,
) {
  const deadline = performance.now() + 30_000;
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30_000)]);
  const rawInput = (args ?? {}) as Record<string, unknown>;

  const ok = (payload: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  });

  const fail = (message: string, info?: OperationErrorInfo) => {
    const body = { error: message, ...(info && { error_info: info }) };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(body) }],
      // Text is retained for legacy MCP clients, including clients that ignore
      // structuredContent. Both copies carry the same legacy error message.
      ...(info && { structuredContent: body }),
      isError: true,
    };
  };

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

  try {
    const input = normaliseInput(payload);
    // Enforce after alias expansion, even for direct calls to undiscovered tools.
    if (readOnly && !permitsProjectTool("reader", name, input)) {
      return fail("This CortexDB connection is read-only");
    }

    // THE DISPATCH IS A TABLE LOOKUP, not a switch. A switch invites a new tool to be added to the catalogue
    // and forgotten here, which surfaces as an unknown-tool error only when a user tries it. A table plus a
    // test that every catalogue entry has a handler makes that impossible.
    const handler = HANDLERS[name];
    if (!Object.hasOwn(HANDLERS, name)) return fail(`unknown tool: ${name}`);

    const invoke = async () => {
      const [service, countTokens] = await Promise.all([
        getService(signal).catch((error: unknown) => {
          if (project) throw new Error("Project store unavailable");
          throw error;
        }),
        prepareTokenizer(),
      ]);
      // The handler and service use the same clock for reads and writes.
      signal.throwIfAborted();
      const now = Date.now();
      service.pinClock(now);
      return handler(input, {
        service, now, countTokens: countTokens ?? undefined, signal, deadline,
        serializeResult: (result) => JSON.stringify(ok(result)), allowSearchWorker: true,
        writeClock: Date.now,
        mayWrite: project ? () => project.tenancy.isCurrent(project.grant) : undefined,
      });
    };
    return await toolQueue.run(signal, async () => {
      if (!project) return ok(await invoke());
      const outcome = await project.tenancy.runTool(project.grant, "mcp", name, input, invoke);
      return outcome.allowed ? ok(outcome.result) : fail("Project role does not permit this operation");
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error), knownRejection(error)?.info);
  }
}

async function main() {
  // HTTP IS OPT-IN AND STDIO IS THE DEFAULT. A stdio server is spawned per client, which is what a desktop
  // agent expects; the HTTP transport exists for the case stdio cannot serve -- several agents sharing one store.
  if (namedGroup !== undefined) {
    if (process.env.CORTEXDB_HTTP_PORT !== undefined || process.env.CORTEXDB_TENANCY_FILE !== undefined) {
      throw new Error("Managed Agent memory groups require local stdio; HTTP and tenancy overrides are not permitted");
    }
    if (process.env.CORTEXDB_TOOL_PROFILE !== "core") throw new Error("Managed Agent groups require the core tool profile");
  }
  const httpOptions = httpOptionsFromEnv();
  const tenancy = loadTenancy();
  if (tenancy && !httpOptions) throw new Error("CORTEXDB_TENANCY_FILE requires MCP HTTP via CORTEXDB_HTTP_PORT");
  const service = tenancy ? undefined : openLegacyStore();
  const getLegacyService = service && legacyProvider(service);

  if (httpOptions) {
    const connection = (grant?: ProjectGrant): [ServiceProvider, ProjectConnection?] => {
      if (tenancy && grant) return [(signal) => tenancy.service(grant, signal), { tenancy, grant }];
      if (!getLegacyService) throw new Error("Project credential required");
      return [getLegacyService];
    };
    const running = await startHttpTransport((grant) => createProtocolServer(...connection(grant)), {
      ...httpOptions,
      tenancy,
      modernServer: (grant) => createModernServer(...connection(grant)),
    });
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try {
        await running.close();
        await tenancy?.close();
        service?.close();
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
        (tenancy ? "(isolated project stores, auth: project bearer)\n" :
          `(db: ${DB_PATH}, auth: ${running.token ? "bearer" : "none, loopback only"})\n`),
    );

    return;
  }

  if (!getLegacyService) throw new Error("Database unavailable");
  serveStdio(() => createModernServer(getLegacyService));

  // stdout is the protocol channel: a stray console.log here corrupts the MCP stream.
  // Diagnostics go to stderr, where the client can log them without breaking framing.
  process.stderr.write(`cortexdb mcp server ready (db: ${DB_PATH})\n`);
}
main().catch((error) => {
  process.stderr.write(`cortexdb mcp failed: ${error}\n`);
  process.exit(1);
});
