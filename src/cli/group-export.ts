import { agentDefinitions, normaliseAgentId } from "./agents.js";
import { injectJsonServer, injectTomlServer, type ServerEntry } from "./config-writer.js";
import { checkedGroupLauncher, renderManualGroupExport } from "./manual-group-export.js";

export function renderGroupExport(target: string, name: string, entry: ServerEntry): string {
  const key = target.trim().toLowerCase();
  const normalizedTarget = key === "dsh" ? "deepseek-harness" : normaliseAgentId(key) ?? key;
  const definition = agentDefinitions().find(agent => agent.id === normalizedTarget);
  if (!definition || normalizedTarget === "continue") return renderManualGroupExport(normalizedTarget, name, entry);
  if (definition.resolutionError) throw new Error(definition.resolutionError);
  const adapted = {...checkedGroupLauncher(name, entry), nativeCopilot: definition.nativeCopilot,
    nativeOpenCode: definition.nativeOpenCode, nativeCline: definition.id === "cline"};
  return definition.format === "toml"
    ? injectTomlServer(null, name, adapted).content
    : injectJsonServer(null, name, adapted).content;
}
