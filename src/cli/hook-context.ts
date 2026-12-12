import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isCurrentlyTrue } from "../engine/temporal.js";
import { MemoryService } from "../storage/service.js";
import { loadOrCreateKey } from "../storage/encryption.js";

const PROMPT_EVENT = "UserPromptSubmit";
const TOOL_EVENT = "PreToolUse";
const MAX_INPUT_BYTES = 64 * 1024;
const GENERATED_ID = /^mem_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const shellTools = new Set(["Bash", "PowerShell"]);

async function readEvent(input: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Hook input exceeded its size limit.");
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    hook_event_name?: unknown;
    prompt?: unknown;
    tool_name?: unknown;
    tool_input?: { command?: unknown };
  } | null;
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("Expected a hook event.");
  return event;
}

function openHookService(dbPath: string): MemoryService {
  if (!isAbsolute(dbPath) || !statSync(dbPath).isFile()) throw new Error("Expected an absolute path to a project database.");
  const hasKey = process.env.CORTEXDB_ENCRYPTION_KEY !== undefined || process.env.CORTEXDB_KEY_FILE !== undefined;
  const encryptionKey = hasKey ? loadOrCreateKey(dbPath, process.env, { create: false }).key : undefined;
  return new MemoryService({ dbPath, readonly: true, encryptionKey });
}

export async function hookContext(dbPath: string, input: AsyncIterable<Buffer>): Promise<object> {
  let service: MemoryService | undefined;
  try {
    const event = await readEvent(input);
    if (event.hook_event_name !== PROMPT_EVENT || typeof event.prompt !== "string") return {};
    const prompt = event.prompt.trim().slice(0, 2000);
    if (!prompt) return {};
    service = openHookService(dbPath);
    const now = Date.now();
    const trace = service.query(prompt, { topK: 5, now });
    if (!trace.seeds.length) return {};

    // Only opaque IDs cross into the client's privileged hook context.
    const refs = trace.ranked.filter(({ node }) =>
      !node.is_guardrail && isCurrentlyTrue(node, now) && GENERATED_ID.test(node.id),
    ).map(({ node }) => node.id);
    if (!refs.length) return {};
    return {
      hookSpecificOutput: {
        hookEventName: PROMPT_EVENT,
        additionalContext: `CortexDB found candidate memory IDs ${refs.join(", ")}. Use memory_history to inspect a relevant reference.`,
      },
    };
  } catch {
    process.stderr.write("CortexDB hook could not read the configured local project database or input.\n");
    return {};
  } finally {
    service?.close();
  }
}

function denyTool(reason: string) {
  return {
    hookSpecificOutput: {
      hookEventName: TOOL_EVENT,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

export async function hookGuard(
  dbPath: string,
  input: AsyncIterable<Buffer>,
  scope: { principal?: string; project?: string; environment?: string },
): Promise<object> {
  let service: MemoryService | undefined;
  try {
    const event = await readEvent(input);
    if (event.hook_event_name !== TOOL_EVENT) return {};
    if (typeof event.tool_name !== "string") return denyTool("CortexDB could not identify the pending shell tool.");
    if (!shellTools.has(event.tool_name)) return {};
    const action = event.tool_input?.command;
    if (typeof action !== "string" || !action.trim()) return denyTool("CortexDB could not read the pending shell command.");
    service = openHookService(dbPath);
    const { verdict } = service.verifyStoredAction({ ...scope, action, now: Date.now() });
    switch (verdict) {
      case "DENY": return denyTool("A CortexDB project rule blocked this shell action.");
      case "REQUIRE_CONFIRMATION": return denyTool("A CortexDB project rule requires an operator to review this shell action.");
      case "UNDECIDED": return denyTool("CortexDB could not evaluate an applicable project rule for this shell action.");
      default: return {};
    }
  } catch {
    return denyTool("CortexDB could not read the configured project policy or hook input.");
  } finally {
    service?.close();
  }
}
