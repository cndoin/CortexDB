/** Additive, standalone configuration fragments for named memory groups.
 * No existing client configuration is read or written here. Consumers merge by
 * the unique registration name (for DSH, the persistent Cordis row id).
 */
import { basename, dirname, isAbsolute, win32 } from "node:path";
import type { ServerEntry } from "./config-writer.js";
import { EXTRA_JSON_TARGETS } from "./group-access.js";
import { isValidAgentGroupName } from "./memory-group-name.js";

const GROUP_PREFIX = "cortexdb-group-";
const isWinAbsolute = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
const absolute = (path: string): boolean => isAbsolute(path) || isWinAbsolute(path);
const nativeDirname = (path: string): string => isWinAbsolute(path) ? win32.dirname(path) : dirname(path);
const nativeBasename = (path: string): string => isWinAbsolute(path) ? win32.basename(path) : basename(path);

function json(value: unknown): string { return JSON.stringify(value, null, 2) + "\n"; }

export function checkedGroupLauncher(name: string, entry: ServerEntry): ServerEntry {
  const slug = name.slice(GROUP_PREFIX.length);
  if (!name.startsWith(GROUP_PREFIX) || !isValidAgentGroupName(slug)) {
    throw new Error("Invalid named group registration; expected cortexdb-group-<portable-slug>");
  }
  if (entry.env?.CORTEXDB_AGENT_GROUP !== slug || entry.env.CORTEXDB_TOOL_PROFILE !== "core") {
    throw new Error("Named group exports require matching CORTEXDB_AGENT_GROUP and core tool profile");
  }
  if (!entry.env?.CORTEXDB_PATH || !absolute(entry.env.CORTEXDB_PATH)) {
    throw new Error("A group registration requires its explicit absolute CORTEXDB_PATH");
  }
  const db = entry.env.CORTEXDB_PATH;
  const parent = nativeDirname(db);
  if (nativeBasename(db) !== "memory.db" || nativeBasename(parent) !== slug ||
      nativeBasename(nativeDirname(parent)) !== "shared" ||
      nativeBasename(nativeDirname(nativeDirname(parent))) !== ".cortexdb") {
    throw new Error("Named group export requires the matching managed group database path");
  }
  // Do not let unrelated adapter hints leak into another client's fragment.
  return {command:entry.command, args:[...entry.args], env:{...entry.env}};
}

// The web server must not import native profile resolution. Keep verification
// entirely deterministic from a requested target and the generated launcher.
export function renderManualGroupExport(normalizedTarget: string, name: string, entry: ServerEntry): string {
  const launcher = checkedGroupLauncher(name,entry);
  const servers = { [name]: launcher };
  if (normalizedTarget === "deepseek-harness") {
    // Output exactly one full row with a stable ID. Cordis INSERT patches
    // append; applying this overlay twice inserts duplicate IDs and can break
    // startup. Replace the same named overlay file (or merge by row ID), then
    // apply precisely once. Do not append an additional copy of the patch.
    const server = launcher.args[0];
    if (!absolute(launcher.command) || !/^node(?:\.exe)?$/i.test(nativeBasename(launcher.command)) ||
        launcher.args.length !== 1 || !server || !absolute(server) || !server.endsWith(".js")) {
      throw new Error("DeepSeek Harness requires an absolute Node executable and a compiled MCP server");
    }
    return json([{insert:[{
      id: `memory-${name}`,
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: name, transport: "stdio", ...launcher,
        cwd: nativeDirname(server), expandTemplates: false,
      },
    }]}]);
  }
  if((EXTRA_JSON_TARGETS as readonly string[]).includes(normalizedTarget))return json({mcpServers:servers});
  switch (normalizedTarget) {
    case "zcode": return json({mcp:{servers}});
    case "openclaw": return json({mcp:{servers}});
    case "zed": return json({context_servers:servers});
    case "amp": return json({"amp.mcpServers":servers});
    case "continue":
    case "lm-studio": return json({mcpServers:servers});
    // Explicit editor-managed VS Code configuration, not the default Copilot harness.
    case "vscode": return json({servers:{[name]:{type:"stdio",...launcher}}});
    case "hermes": return json({mcp_servers:servers});
    case "langchain": return json({[name]:{transport:"stdio",...launcher}});
    case "continue-cli": return json({mcpServers:[{name,type:"stdio",...launcher}]});
    case "opencode-v1": return json({mcp:{[name]:{type:"local",command:[launcher.command,...launcher.args],environment:launcher.env}}});
    default: throw new Error("Unknown or unsupported MCP group export target: " + normalizedTarget);
  }
}
