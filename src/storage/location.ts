import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { assertAgentGroupLocation } from "./agent-group-location.js";

/** Select a namespace once at process startup. A request cannot supply a database path. */
export function databasePath(
  fallback: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (env.CORTEXDB_AGENT_GROUP !== undefined) {
    if (!env.CORTEXDB_PATH) throw new Error("Managed Agent group requires CORTEXDB_PATH");
    assertAgentGroupLocation(env.CORTEXDB_PATH,env.CORTEXDB_AGENT_GROUP);
    return env.CORTEXDB_PATH;
  }
  if (env.CORTEXDB_PATH) return env.CORTEXDB_PATH;
  const namespace = env.CORTEXDB_NAMESPACE;
  if (namespace === undefined) return fallback;
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(namespace)) {
    throw new Error("CORTEXDB_NAMESPACE must be 1–63 lowercase letters, digits, underscores or hyphens");
  }
  return resolve(homedir(), ".cortexdb", "projects", `ns-${namespace}`, "memory.db");
}

export function globalDatabasePath(): string {
  return join(homedir(), ".cortexdb", "memory.db");
}
