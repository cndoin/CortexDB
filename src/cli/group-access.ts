/** Omitted access is the original additive Join. Only an explicit choice may
 * replace a different, exactly generated access mode. */
export type GroupAccess = "read-only" | "read-write";

export function isGroupAccess(value: unknown): value is GroupAccess {
  return value === "read-only" || value === "read-write";
}

export type GroupOperation<T extends string = string> = {
  action: "join" | "leave";
  group: string;
  target: T;
  access?: GroupAccess;
};

export function accessEnv(access?: GroupAccess): Record<string, string> {
  // Never force READ_ONLY=0. An inherited host restriction may be stricter.
  return access === "read-only" ? { CORTEXDB_READ_ONLY: "1" } : {};
}

/** Export-only profiles use a deliberate merge in the client. A project-level
 * .mcp.json may be shared by several applications and must never be inferred. */
export const EXTRA_JSON_TARGETS = ["minimax-code","pi","antigravity","qoder","codebuddy","mcp-json"] as const;
export const extendedProfiles = [...EXTRA_JSON_TARGETS, "zcode"] as const;
export function exportTarget(raw:string):string {
  const key=raw.toLowerCase().trim();
  if(key==="mcode"||key==="minimax")return "minimax-code";
  if(key==="pi-agent")return "pi";
  if(key==="z-code"||key==="zhipu-code")return "zcode";
  return key;
}

export const MANUAL_GROUP_TARGETS = [
  ...extendedProfiles,
  "deepseek-harness","hermes","openclaw","langchain","continue-cli","opencode-v1",
  "zed","amp","lm-studio","vscode","continue",
] as const;
