/** Additive, standalone configuration fragments for named memory groups.
 * No existing client configuration is read or written here. Consumers merge by
 * the unique registration name (for DSH, the persistent Cordis row id).
 */
import { basename, dirname, isAbsolute, win32 } from "node:path";
import { agentDefinitions, normaliseAgentId } from "./agents.js";
import { injectJsonServer, injectTomlServer, type ServerEntry } from "./config-writer.js";
import { isValidAgentGroupName } from "./memory-group-name.js";

const GROUP_PREFIX = "cortexdb-group-";
const isWinAbsolute = (path: string): boolean => /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
const absolute = (path: string): boolean => isAbsolute(path) || isWinAbsolute(path);
const nativeDirname = (path: string): string => isWinAbsolute(path) ? win32.dirname(path) : dirname(path);
const nativeBasename = (path: string): string => isWinAbsolute(path) ? win32.basename(path) : basename(path);

function canonicalTarget(value: string): string {
  const target = value.trim().toLowerCase();
  return target === "dsh" ? "deepseek-harness" : normaliseAgentId(target) ?? target;
}

function json(value: unknown): string { return JSON.stringify(value, null, 2) + "\n"; }

export function renderGroupExport(target: string, name: string, entry: ServerEntry): string {
  const slug = name.slice(GROUP_PREFIX.length);
  if (!name.startsWith(GROUP_PREFIX) || !isValidAgentGroupName(slug)) {
    throw new Error("Invalid named group registration; expected cortexdb-group-<portable-slug>");
  }
  if (entry.env?.CORTEXDB_AGENT_GROUP !== slug || entry.env.CORTEXDB_TOOL_PROFILE !== "core") {
    throw new Error("Named group exports require matching CORTEXDB_AGENT_GROUP and core tool profile");
  }
  const normalizedTarget = canonicalTarget(target);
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
  const launcher: ServerEntry = {command:entry.command, args:[...entry.args], env:{...entry.env}};
  const servers = { [name]: launcher };
  const definition = agentDefinitions().find(agent => agent.id === normalizedTarget);
  if (definition) {
    if (definition.resolutionError) throw new Error(definition.resolutionError);
    const adapted = {...launcher, nativeCopilot: definition.nativeCopilot,
      nativeOpenCode: definition.nativeOpenCode, nativeCline: definition.id === "cline"};
    return definition.format === "toml"
      ? injectTomlServer(null, name, adapted).content
      : injectJsonServer(null, name, adapted).content;
  }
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
  switch (normalizedTarget) {
    case "openclaw": return json({mcp:{servers}});
    case "zed": return json({context_servers:servers});
    case "amp": return json({"amp.mcpServers":servers});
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
