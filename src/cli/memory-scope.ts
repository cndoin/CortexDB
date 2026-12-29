/** Local database routing for native stdio clients.
 * Distinct files protect against accidental cross-client retrieval and mutation.
 * This is NOT a sandbox against processes running as the same operating-system user.
 * Switching a registration never copies, merges or deletes data.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { databasePath, globalDatabasePath } from "../storage/location.js";
import { isValidMemoryGroupName } from "./memory-group-name.js";

type Flags = ReadonlyMap<string, string | true>;
export function explicitMemoryScope(flags: Flags, env: Record<string, string | undefined> = process.env): boolean {
  return !flags.has("isolated") && (flags.has("db") || flags.has("share-group") || Boolean(env.CORTEXDB_PATH) || env.CORTEXDB_NAMESPACE !== undefined);
}

export function agentMemoryPath(
  agent: string,
  flags: Flags,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(agent) || agent === "all") throw new Error("Expected a named agent");
  if (flags.has("isolated") && (flags.get("isolated") !== true || flags.has("db") || flags.has("share-group"))) throw new Error("--isolated cannot be combined with --db or --share-group");
  const db = flags.get("db");
  const group = flags.get("share-group");
  if (flags.has("db") && flags.has("share-group")) throw new Error("--db and --share-group are mutually exclusive");
  if (flags.has("share-group")) {
    if (typeof group !== "string" || !isValidMemoryGroupName(group)) {
      throw new Error("--share-group must be a portable name: 1–63 lowercase letters, digits, underscores or hyphens, no reserved device names");
    }
    return join(homedir(), ".cortexdb", "shared", group, "memory.db");
  }
  if (flags.has("db")) {
    if (typeof db !== "string" || !db.trim()) throw new Error("--db requires a path");
    return resolve(db.replace(/^~(?=$|[\\/])/, homedir()));
  }
  if (explicitMemoryScope(flags,env)) {
    const selected = databasePath(globalDatabasePath(), env);
    if (selected === ":memory:") return selected;
    return resolve(selected);
  }
  return join(homedir(), ".cortexdb", "agents", agent, "memory.db");
}
