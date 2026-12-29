/**
 * Idempotent configuration updates for supported Agent profiles.
 *
 * THE WHOLE PROBLEM IS THAT SOMEONE ELSE OWNS THESE FILES.
 *
 * A user's `~/.claude.json` may contain hundreds of lines of history, preferences and other
 * MCP servers. A user's `~/.codex/config.toml` may contain comments they care about. An
 * installer that reformats the file is an installer that loses the user's data, and the
 * failure is silent until they notice something missing.
 *
 * So every writer here follows the same three rules:
 *
 *   1. BACK UP BEFORE WRITING. Timestamped, next to the original, never overwritten.
 *   2. TOUCH ONLY OUR OWN KEY. Everything else is preserved byte for byte, including
 *      comments and formatting, because we read and splice rather than parse-and-reserialise.
 *   3. BE IDEMPOTENT. Running install twice must produce a file identical to running it once.
 *      That is checked by comparing the written content, not by hoping.
 *
 * The TOML case is the hard one: there is no TOML parser in the dependency set that
 * round-trips comments, and adding one to preserve formatting would be a large dependency for
 * one config file. Splicing the block textually preserves everything and is what the code
 * below does -- with the boundary detection written defensively, because a TOML splice that
 * guesses wrong corrupts a file.
 */

import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  linkSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { parse as parseToml } from "smol-toml";
import { isDeepStrictEqual } from "node:util";
import { isValidAgentGroupName } from "./memory-group-name.js";
import { readBoundedFile } from "../ingest/bounded-file.js";
import { parseUniqueJson } from "../sdk/unique-json.js";

export interface ServerEntry {
  /** Command the agent should run. */
  command: string;
  args: string[];
  /** Environment for the child process. */
  env?: Record<string, string>;
  /** Use native Copilot JSON fields, preserving any existing tool restrictions. */
  nativeCopilot?: boolean;
  /** Cline 4 stores launch options under transport. */
  nativeCline?: boolean;
  nativeOpenCode?: boolean;
}

export interface WriteResult {
  path: string;
  /** true when the file content changed. */
  changed: boolean;
  /** Path of the backup, when one was made. */
  backup: string | null;
  /** What happened, for the summary table. */
  action: "created" | "updated" | "unchanged" | "skipped";
  /** Non-fatal problems. */
  notes: string[];
}

/** Timestamped sibling backup. Never overwrites an existing backup. */
export function backupPathFor(filePath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const base = `${filePath}.${stamp}.bak`;

  if (!existsSync(base)) return base;

  // Two runs inside the same second must not clobber each other's backup.
  for (let n = 2; n < 1000; n++) {
    const candidate = `${filePath}.${stamp}-${n}.bak`;
    if (!existsSync(candidate)) return candidate;
  }

  throw new Error(`could not find a free backup name for ${filePath}`);
}

/** Copy to a timestamped backup. Returns the backup path. */
export function backupFile(filePath: string): string {
  const backup = backupPathFor(filePath);
  copyFileSync(filePath, backup, constants.COPYFILE_EXCL);
  return backup;
}

/**
 * Write via a temporary file and rename.
 *
 * A half-written config is a broken agent, and a crash mid-write is exactly when the user is
 * least able to diagnose it. `rename` is atomic on the same filesystem, so the file is either
 * the old content or the new one.
 */
/** Reject non-regular files rather than silently replacing a symlink or directory. */
function existingConfigMode(filePath: string): number | undefined {
  try {
    const info = lstatSync(filePath);
    if (info.isSymbolicLink()) throw new Error("refusing to replace a symbolic link; configure its target explicitly");
    if (!info.isFile()) throw new Error("refusing to replace a non-regular configuration file");
    return info.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function atomicWrite(filePath: string, content: string): void {
  const mode = existingConfigMode(filePath);
  const temporary = `${filePath}.cortexdb-tmp-${randomUUID()}`;
  let created = false;
  try {
    // Start private even with a permissive umask, and retain the existing POSIX mode
    // before publishing. Windows ACLs are not representable by POSIX mode bits.
    const fd = openSync(temporary, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, content, "utf8");
    } finally {
      closeSync(fd);
    }
    if (mode !== undefined && process.platform !== "win32") chmodSync(temporary, mode);
    renameSync(temporary, filePath);
  } catch (error) {
    if (created) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort: the original failure is the useful one.
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------- JSON

/**
 * Merge an MCP server entry into a JSON config, preserving everything else.
 *
 * The shape is `{ mcpServers: { <name>: { command, args, env? } } }`, which Claude Code,
 * Cursor, Windsurf, Cline and Claude Desktop all accept.
 *
 * Validate the complete JSON and splice only changed settings. JSONC profiles
 * with comments need a manual merge.
 */
export function injectJsonServer(
  original: string | null,
  serverName: string,
  entry: ServerEntry
): { content: string; changed: boolean; notes: string[] } {
  const notes: string[] = [];

  let parsed: Record<string, unknown> = {};

  // Detect comments BEFORE parsing, because a file with comments in it usually FAILS to
  // parse, and the useful message is "your file has comments, which JSON does not allow"
  // rather than a parser offset. The previous version checked after parsing and was
  // therefore unreachable for exactly the files that needed the message.
  const hasComments = original !== null && /^\s*\/\//m.test(original);

  if (original !== null && original.trim().length > 0) {
    try {
      parsed = parseUniqueJson(original) as Record<string, unknown>;
    } catch {
      // REFUSE rather than overwrite. A config we cannot parse may hold the user's entire
      // agent history, and "reformat it for them" is how that gets deleted.
      const hint = hasComments
        ? " The file contains // comments; JSON does not allow them, so remove the comments or edit the file by hand."
        : "";

      throw new Error(
        `existing file is not valid JSON or contains ambiguous duplicate keys; refusing to overwrite it.${hint}`
      );
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("existing file is valid JSON but not an object; refusing to overwrite it");
    }

  }

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  if (entry.nativeOpenCode) {
    const mcp = parsed.mcp === undefined ? {} : parsed.mcp;
    if (!isRecord(mcp)) throw new Error("existing OpenCode mcp is not an object; refusing to overwrite it");
    // V1 put names directly under mcp. Never silently migrate files or mix V1/V2.
    if (Object.entries(mcp).some(([key,value]) => key !== "servers" && isRecord(value) && (value.type === "local" || value.type === "remote" || Object.hasOwn(value,"command") || Object.hasOwn(value,"url")))) {
      throw new Error("existing OpenCode mcp layout may be V1; review manually or print mcp-config --target opencode-v1");
    }
    const servers = mcp.servers === undefined ? {} : mcp.servers;
    if (!isRecord(servers)) throw new Error("existing OpenCode mcp.servers is not an object");
    const previous = servers[serverName];
    if (previous !== undefined && (!isRecord(previous) || previous.type !== "local" ||
        Object.hasOwn(previous, "url") || Object.hasOwn(previous, "oauth") || Object.hasOwn(previous, "headers"))) {
      throw new Error("existing OpenCode server is not a local stdio configuration; review it manually");
    }
    const previousEnv = isRecord(previous) ? previous.environment : undefined;
    if (previousEnv !== undefined && !isRecord(previousEnv)) throw new Error("existing OpenCode environment is not an object");
    const merged = { ...(isRecord(previous) ? previous : {}), type: "local",
      command: [entry.command, ...entry.args], environment: {...(previousEnv ?? {}), ...entry.env} };
    if (JSON.stringify(previous) === JSON.stringify(merged)) return {content: original ?? "", changed: false, notes};
    const next = {...parsed, mcp:{...mcp, servers:{...servers,[serverName]:merged}}};
    return {content: editJsonProfile(original,parsed,next),changed:true,notes};
  }

  const servers = parsed.mcpServers;

  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new Error("existing `mcpServers` is not an object; refusing to overwrite it");
  }

  const existingServers = (servers ?? {}) as Record<string, unknown>;
  const previous = existingServers[serverName];
  if (previous !== undefined && !isRecord(previous)) throw new Error("existing server is not an object; refusing to overwrite it");
  if (isRecord(previous) && (Object.hasOwn(previous, "url") || Object.hasOwn(previous, "httpUrl") ||
      Object.hasOwn(previous, "headers") || (previous.type !== undefined && previous.type !== "stdio") ||
      (!entry.nativeCline && previous.transport !== undefined))) {
    throw new Error("existing server is not an unambiguous local stdio configuration; review it manually");
  }

  const desired: Record<string, unknown> = {
    command: entry.command,
    args: entry.args,
  };
  if (entry.nativeCopilot) {
    desired.type = "stdio";
    const configuredTools = (previous as { tools?: unknown } | null | undefined)?.tools;
    desired.tools = configuredTools === undefined ? ["*"] : configuredTools;
  }
  if (entry.env && Object.keys(entry.env).length > 0) {
    desired.env = entry.env;
  }

  // Preserve any keys the user added under our own server name (a custom env var, say)
  // by merging rather than replacing -- but our command/args always win, because a stale
  // path is the single most common breakage after moving the checkout.
  //
  // `env` needs its own merge. Spreading the top level alone replaced the whole env object,
  // so a user's MY_FLAG disappeared on install -- caught by the test that adds one.
  const previousRecord =
    previous !== undefined && typeof previous === "object" && previous !== null
      ? (previous as Record<string, unknown>)
      : null;

  const transport = entry.nativeCline ? previousRecord?.transport : undefined;
  if (transport !== undefined && (!transport || typeof transport !== "object" || Array.isArray(transport)
    || (transport as Record<string, unknown>).type !== "stdio")) {
    throw new Error("Existing Cline transport is not stdio. Review it before installing CortexDB.");
  }
  if (transport !== undefined && (["command","args","env"].some(key=>Object.hasOwn(previousRecord!,key))
    || ["url","httpUrl","headers"].some(key=>Object.hasOwn(transport,key)))) {
    throw new Error("Ambiguous Cline transport configuration. Review the local stdio entry before installing.");
  }
  const launch = (transport as Record<string, unknown> | undefined) ?? previousRecord;
  if (launch && launch.env !== undefined && !isRecord(launch.env)) throw new Error("existing environment is not an object; review it manually");
  const previousEnv =
    launch !== null &&
    typeof launch.env === "object" &&
    launch.env !== null &&
    !Array.isArray(launch.env)
      ? (launch.env as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = previousRecord
    ? {
        ...previousRecord,
        ...desired,
        env: { ...previousEnv, ...(desired.env as Record<string, string> | undefined ?? {}) },
      }
    : desired;

  // Drop an empty env rather than writing `"env": {}`, which some clients treat as a
  // configured-but-empty environment.
  if (merged.env !== undefined && Object.keys(merged.env as object).length === 0) {
    delete merged.env;
  }

  if (entry.nativeCline) {
    merged.transport = {
      ...(transport as Record<string, unknown> | undefined),
      type: "stdio",
      ...desired,
      ...(merged.env ? { env: merged.env } : {}),
    };
    delete merged.command;
    delete merged.args;
    delete merged.env;
  }

  if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(merged)) {
    return { content: original ?? "", changed: false, notes };
  }

  const next = {
    ...parsed,
    mcpServers: { ...existingServers, [serverName]: merged },
  };

  return { content: editJsonProfile(original,parsed,next), changed: true, notes };
}

// ---------------------------------------------------------------------------- TOML

/** Find comment start without mistaking hashes inside quoted keys/values. */
function tomlUnquotedOffset(line: string, sought: string): number {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote === '"' && char === "\\") { i++; continue; }
    if (quote && char === quote) quote = "";
    else if (!quote && (char === '"' || char === "'")) quote = char;
    else if (!quote && char === sought) return i;
  }
  return line.length;
}

/** A canonical path distinguishes a literal dotted key from multiple path segments. */
function tomlKeyPath(source: string): { name: string; escaped: boolean } | null {
  let at = 0;
  const keys: string[] = [];
  let escaped = false;
  const skip = () => { while (at < source.length && /[ \t]/.test(source[at])) at++; };
  do {
    skip();
    const start = at;
    let key: string;
    if (source[at] === '"' || source[at] === "'") {
      const quote = source[at++];
      while (at < source.length && source[at] !== quote) {
        if (quote === '"' && source[at] === "\\") { escaped = true; at++; }
        at++;
      }
      if (source[at++] !== quote) return null;
      const raw = source.slice(start, at);
      if (!validateTomlValue(raw)) return null;
      // Decode the quoted key with the same spec parser used for whole-document
      // validation. In particular, \uXXXX and \UXXXXXXXX must not be conflated.
      try {
        const parsed = parseToml(`${raw} = true`, TOML_PARSE_OPTIONS);
        const names = Object.keys(parsed);
        if (names.length !== 1) return null;
        key = names[0];
      } catch { return null; }
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(source.slice(at));
      if (!match) return null;
      key = match[0];
      at += key.length;
    }
    keys.push(key.replace(/%/g, "%25").replace(/\./g, "%2E"));
    skip();
    if (at === source.length) return { name: keys.join("."), escaped };
    if (source[at++] !== ".") return null;
  } while (at < source.length);
  return null;
}

type TomlStatement = {
  kind: "table" | "assignment";
  name: string;
  escaped: boolean;
  start: number;
  end: number;
  arrayTable?: boolean;
  value?: string;
};

/**
 * Bounded statement scanner. Trust section keys often contain quoted absolute paths,
 * including dots, spaces, brackets and escaped Windows separators. Array values can
 * span several lines with comments. Neither may be confused with a new table header.
 * Multiline strings and inline tables crossing lines remain explicitly unsupported.
 */
function scanTomlStatements(lines: string[]): { statements: TomlStatement[]; problem?: string } {
  const statements: TomlStatement[] = [];
  function problem(index: number, message: string) {
    // Never include original configuration values in a diagnostic.
    return { statements: [], problem: `line ${index + 1}: ${message}` };
  }
  function clean(line: string) { return line.slice(0, tomlUnquotedOffset(line, "#")).trim(); }
  function balance(value: string, stack: string[]): { continuation: boolean; bad: boolean } {
    let quote = "";
    for (let at = 0; at < value.length; at++) {
      const char = value[at];
      if (quote) {
        if (quote === '"' && char === "\\") { at++; continue; }
        if (char === quote) quote = "";
        continue;
      }
      if (char === '"' || char === "'") {
        if (value.slice(at, at + 3) === char.repeat(3)) return { continuation: false, bad: true };
        quote = char;
      } else if (char === "[" || char === "{") stack.push(char);
      else if (char === "]" || char === "}") {
        if (stack.pop() !== (char === "]" ? "[" : "{")) return { continuation: false, bad: true };
      }
    }
    return { continuation: stack.length !== 0, bad: !!quote || stack.includes("{") };
  }
  for (let i = 0; i < lines.length; i++) {
    const trimmed = clean(lines[i]);
    if (!trimmed) continue;
    if (trimmed.startsWith("[")) {
      const arrayTable = trimmed.startsWith("[[");
      const width = arrayTable ? 2 : 1;
      const close = arrayTable ? "]]" : "]";
      const key = trimmed.endsWith(close) ? tomlKeyPath(trimmed.slice(width, -width).trim()) : null;
      if (!key) return problem(i, "malformed table header");
      statements.push({ kind: "table", ...key, start: i, end: i + 1, arrayTable });
      continue;
    }
    const equals = tomlUnquotedOffset(trimmed, "=");
    const key = equals < trimmed.length ? tomlKeyPath(trimmed.slice(0, equals).trim()) : null;
    // Escaped assignment keys remain unsupported: they may alias a reserved MCP setting.
    if (!key || key.escaped) return problem(i, "unsupported or malformed key/value pair");
    const start = i;
    const chunks = [trimmed.slice(equals + 1).trimStart()];
    const stack: string[] = [];
    let state = balance(chunks[0], stack);
    while (!state.bad && state.continuation && chunks[0].startsWith("[") && i + 1 < lines.length) {
      // A fresh bracket-looking line is array content until its delimiter is closed.
      const chunk = clean(lines[++i]);
      chunks.push(chunk);
      state = balance(chunk, stack);
    }
    const value = chunks.join(" ");
    if (state.bad || state.continuation || !validateTomlValue(value)) {
      return problem(start, "unsupported or malformed key/value pair");
    }
    statements.push({ kind: "assignment", ...key, start, end: i + 1, value });
  }
  return { statements };
}

/** Find the extent of a table and contiguous child tables, not fake headers in arrays. */
export function findTomlTable(source: string, tablePath: string): { start: number; end: number } | null {
  const lines = source.split(/\r?\n/);
  const scan = scanTomlStatements(lines);
  if (scan.problem) return null;
  const path = tomlKeyPath(tablePath)?.name;
  if (path === undefined) return null;
  let start = -1;
  for (const statement of scan.statements) {
    if (statement.kind !== "table") continue;
    if (statement.name === path) {
      if (statement.arrayTable || statement.escaped || start !== -1) return null;
      start = statement.start;
    } else if (start !== -1 && !statement.name.startsWith(`${path}.`)) {
      return { start, end: statement.start };
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return { start, end };
}

/** Disabled is a property of the server table only, not a nested env variable. */
export function tomlServerDisabled(source: string, serverName: string): boolean {
  const parent = `mcp_servers.${serverName}`;
  const scan = scanTomlStatements(source.split(/\r?\n/));
  if (scan.problem) return false;
  let section = "";
  for (const statement of scan.statements) {
    if (statement.kind === "table") section = statement.name;
    else if (section === parent && statement.name === "enabled" && statement.value === "false") return true;
  }
  return false;
}

/** The read-only probe launches generated settings, never stored client commands/env.
 * Accept quoted table headers, comments and non-adjacent env sections, but decline
 * custom fields or nested tables; those still require the native client to test. */
export function tomlServerMatchesGenerated(source: string, serverName: string, entry: ServerEntry): boolean {
  const parent = `mcp_servers.${serverName}`;
  function ownStatements(content: string): string[] | null {
    const scan = scanTomlStatements(content.split(/\r?\n/));
    if (scan.problem) return null;
    let section = "";
    const result: string[] = [];
    const seenTables = new Set<string>();
    const seenKeys = new Set<string>();
    for (const statement of scan.statements) {
      if (statement.kind === "table") {
        section = statement.name;
        if (section !== parent && !section.startsWith(`${parent}.`)) continue;
        if (statement.escaped || statement.arrayTable || seenTables.has(section)) return null;
        if (section !== parent && section !== `${parent}.env`) return null;
        seenTables.add(section);
        result.push(`[${section}]`);
      } else if (section === parent || section.startsWith(`${parent}.`)) {
        const full = `${section}.${statement.name}`;
        if (seenKeys.has(full)) return null;
        seenKeys.add(full);
        result.push(`${full}=${statement.value}`);
      }
    }
    return result.sort();
  }
  // Validate the entire document's target layout (including aliases/dotted settings)
  // before a structural comparison. This does not read files or invoke any command.
  try {
    if (injectTomlServer(source, serverName, entry).changed) return false;
  } catch { return false; }
  const actual = ownStatements(source);
  const expected = ownStatements(injectTomlServer(null, serverName, entry).content);
  return actual !== null && expected !== null && JSON.stringify(actual) === JSON.stringify(expected);
}

/** Render the TOML block for our server. */
export function renderTomlBlock(serverName: string, entry: ServerEntry): string {
  const quoted = (value: string) =>
    // TOML basic strings escape backslashes, which Windows paths are full of.
    `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${quoted(entry.command)}`,
    `args = [${entry.args.map(quoted).join(", ")}]`,
  ];

  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push("", `[mcp_servers.${serverName}.env]`);
    for (const [key, value] of Object.entries(entry.env)) {
      lines.push(`${key} = ${quoted(value)}`);
    }
  }

  return lines.join("\n");
}

/**
 * Splice our table into a TOML document.
 *
 * Deliberately textual. A parse-and-reserialise would lose comments, key order and any
 * formatting the user chose, and `config.toml` is a file people hand-edit.
 */
export function injectTomlServer(
  original: string | null,
  serverName: string,
  entry: ServerEntry
): { content: string; changed: boolean; notes: string[] } {
  const notes: string[] = [];
  const source = original ?? "";
  const originalCheck = validateTomlSnippet(source);
  if (!originalCheck.ok) throw new Error(`refusing to write invalid TOML: ${originalCheck.problem}`);
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const parentPath = `mcp_servers.${serverName}`;
  const envPath = `${parentPath}.env`;

  function statements() {
    const scan = scanTomlStatements(lines);
    if (scan.problem) throw new Error(`refusing to write invalid TOML: ${scan.problem}`);
    return scan.statements;
  }
  function tables() {
    const result: { name: string; start: number; end: number }[] = [];
    for (const statement of statements()) {
      if (statement.kind !== "table") continue;
      const { name, start, escaped, arrayTable } = statement;
      if (escaped && (name === "mcp_servers" || name.startsWith("mcp_servers."))) {
        throw new Error("TOML table naming requires manual review before installing");
      }
      if (arrayTable && (name === "mcp_servers" || name === parentPath || name.startsWith(`${parentPath}.`))) {
        throw new Error("TOML arrays of MCP tables require manual review before installing");
      }
      // A table under a managed scalar/env key collides with a new assignment.
      if (["command", "args", "env", "url", "bearer_token_env_var", "http_headers", "env_http_headers"]
        .some(key => (name === `${parentPath}.${key}` && name !== envPath) || name.startsWith(`${parentPath}.${key}.`))) {
        throw new Error("TOML nested MCP settings require manual review before installing");
      }
      if (result.length) result[result.length - 1].end = start;
      result.push({ name, start, end: lines.length });
    }
    return result;
  }
  const sections = tables();
  for (const name of [parentPath, envPath]) {
    if (sections.filter((section) => section.name === name).length > 1) {
      throw new Error("Duplicate TOML MCP tables require manual review before installing");
    }
  }

  // Dotted or inline settings may define the target without a header. Do not reinterpret.
  let section = "";
  for (const statement of statements()) {
    if (statement.kind === "table") { section = statement.name; continue; }
    const name = statement.name;
    const full = section ? `${section}.${name}` : name;
    if ((section === "" || section === "mcp_servers") &&
        (full === parentPath || full.startsWith(`${parentPath}.`) || full === "mcp_servers")) {
      throw new Error("TOML inline or dotted MCP settings require manual review before installing");
    }
    if (section === parentPath && ["url", "bearer_token_env_var", "http_headers", "env_http_headers"].includes(name)) {
      throw new Error("existing TOML server is not a local stdio configuration; review manually");
    }
    if (section === parentPath && (name === "env" || name.startsWith("env.") || name.startsWith("command.") || name.startsWith("args."))) {
      throw new Error("TOML inline or dotted MCP settings require manual review before installing");
    }
    if (section === envPath && Object.keys(entry.env ?? {}).some(key => name.startsWith(`${key}.`))) {
      throw new Error("TOML dotted MCP environment settings require manual review before installing");
    }
  }

  const quoted = (value: string) => JSON.stringify(value).replace(/\u007f/g, "\\u007F");
  function updateSection(name: string, desired: Record<string, string>) {
    const matches = tables().filter((table) => table.name === name);
    if (!matches.length) {
      if (lines.length && lines.at(-1) !== "") lines.push("");
      lines.push(`[${name}]`, ...Object.entries(desired).map(([key, value]) => `${key} = ${value}`));
      return;
    }
    const { start, end } = matches[0];
    const remaining = new Map(Object.entries(desired));
    const seen = new Set<string>();
    // Replace only complete managed statements. For a multiline args array, keep
    // its comments as standalone lines and retain the final inline comment.
    const assignments = statements().filter(statement => statement.kind === "assignment" &&
      statement.start > start && statement.start < end && Object.hasOwn(desired, statement.name));
    let delta = 0;
    for (const statement of assignments) {
      const key = statement.name;
      if (seen.has(key)) throw new Error("Duplicate TOML MCP settings require manual review before installing");
      seen.add(key);
      const first = statement.start + delta;
      const last = statement.end + delta - 1;
      const indent = /^\s*/.exec(lines[first])![0];
      const earlierComments = lines.slice(first, last).flatMap(line => {
        const offset = tomlUnquotedOffset(line, "#");
        return offset < line.length ? [indent + line.slice(offset)] : [];
      });
      const offset = tomlUnquotedOffset(lines[last], "#");
      const suffix = lines[last].slice(offset);
      const replacement = `${indent}${key} = ${desired[key]}${suffix ? " " + suffix : ""}`;
      lines.splice(first, last - first + 1, ...earlierComments, replacement);
      delta += earlierComments.length + 1 - (last - first + 1);
      remaining.delete(key);
    }
    // New keys precede trailing comments/blanks that commonly introduce the next table.
    let insertion = end + delta;
    while (insertion > start + 1 &&
      (lines[insertion - 1].trim() === "" || lines[insertion - 1].trimStart().startsWith("#"))) insertion--;
    lines.splice(insertion, 0, ...Array.from(remaining, ([key, value]) => `${key} = ${value}`));
  }

  updateSection(parentPath, {
    command: quoted(entry.command),
    args: `[${entry.args.map(quoted).join(", ")}]`,
  });
  if (entry.env && Object.keys(entry.env).length > 0) {
    updateSection(envPath, Object.fromEntries(Object.entries(entry.env).map(([key, value]) => [key, quoted(value)])));
  }
  const content = lines.join(newline) + newline;
  const resultCheck = validateTomlSnippet(content);
  if (!resultCheck.ok) throw new Error(`refusing to write invalid TOML: ${resultCheck.problem}`);
  return { content, changed: content !== source, notes };
}

/**
 * Bounded syntax check for the single-line TOML values this textual writer accepts.
 * It is not a full TOML parser (e.g. it does not resolve all table collisions or
 * calendar ranges). Unsupported layouts must be reviewed manually.
 */
function validateTomlValue(source: string): boolean {
  let at = 0;
  const skip = () => { while (at < source.length && /[ \t]/.test(source[at])) at++; };
  function string(): boolean {
    const quote = source[at++];
    while (at < source.length) {
      const char = source[at++];
      if (char === quote) return true;
      if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(char)) return false;
      if (quote === '"' && char === "\\") {
        const escaped = source[at++];
        if (!escaped) return false;
        if (escaped === "u" || escaped === "U") {
          const width = escaped === "u" ? 4 : 8;
          const hex = source.slice(at, at + width);
          if (hex.length !== width || !/^[0-9a-f]+$/i.test(hex)) return false;
          const codepoint = Number.parseInt(hex, 16);
          if (codepoint > 0x10FFFF || (codepoint >= 0xD800 && codepoint <= 0xDFFF)) return false;
          at += width;
        } else if (!'btnfr"\\'.includes(escaped)) return false;
      }
    }
    return false;
  }
  function key(): boolean {
    skip();
    if (source[at] === '"' || source[at] === "'") return string();
    const match = /^[A-Za-z0-9_-]+/.exec(source.slice(at));
    if (!match) return false;
    at += match[0].length;
    return true;
  }
  function value(depth = 0): boolean {
    if (depth > 64) return false;
    skip();
    const char = source[at];
    if (char === '"' || char === "'") return string();
    if (char === "[" || char === "{") {
      const array = char === "[", close = array ? "]" : "}";
      at++; skip();
      if (source[at] === close) { at++; return true; }
      while (at < source.length) {
        if (!array) {
          if (!key()) return false;
          skip();
          while (source[at] === ".") { at++; if (!key()) return false; skip(); }
          if (source[at++] !== "=") return false;
        }
        if (!value(depth + 1)) return false;
        skip();
        if (source[at] === close) { at++; return true; }
        if (source[at++] !== ",") return false;
        skip();
        if (source[at] === close) { if (!array) return false; at++; return true; }
      }
      return false;
    }
    const match = /^[^\t,\]\}#]+/.exec(source.slice(at));
    if (!match) return false;
    const token = match[0].trimEnd();
    at += match[0].length;
    // TOML bare primitives; keep unsupported bare words out of a config write.
    const digits = "(?:0|[1-9](?:_?[0-9])*)";
    const fraction = "[0-9](?:_?[0-9])*";
    const decimal = new RegExp(`^[+-]?${digits}(?:\\.${fraction})?(?:[eE][+-]?${fraction})?$`);
    if (/^(?:true|false|[+-]?(?:inf|nan))$/.test(token) || decimal.test(token) ||
      /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(token) || /^0o[0-7](?:_?[0-7])*$/.test(token) ||
      /^0b[01](?:_?[01])*$/.test(token)) return true;
    // A legacy Date parser can normalize 2026-02-30 into March. Only accept an
    // actual calendar date/time with bounded components in the editable subset.
    const date = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](.+))?$/.exec(token);
    let time = token;
    if (date) {
      const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) return false;
      if (date[4] === undefined) return true;
      time = date[4];
    }
    const clock = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|[+-](\d{2}):(\d{2}))?$/.exec(time);
    return !!clock && Number(clock[1]) <= 23 && Number(clock[2]) <= 59 && Number(clock[3]) <= 59 &&
      (!clock[4] || !!date) && (!clock[5] || !!date && Number(clock[5]) <= 23 && Number(clock[6]) <= 59);
  }
  if (!value()) return false;
  skip();
  return at === source.length || source[at] === "#";
}

const TOML_PARSE_OPTIONS = { integersAsBigInt: true, unsafeKeyBehaviour: "throw", maxDepth: 64 } as const;

/** Validate complete TOML before and after a splice. The parser's object is never
 * reserialized or merged into configuration; original bytes remain authoritative.
 * A valid document outside our bounded editable subset still needs manual review. */
export function validateTomlSnippet(source: string): { ok: boolean; problem?: string } {
  // Comments are syntax too. Reject bare CR/control characters before stripping comments.
  if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(source.replace(/\r\n/g, "\n"))) {
    return { ok: false, problem: "invalid control character" };
  }
  if (source.includes("\r\n") && /(?<!\r)\n/.test(source)) {
    return { ok: false, problem: "mixed newline styles require manual review" };
  }
  try { parseToml(source, TOML_PARSE_OPTIONS); }
  catch (error) {
    // Parser errors may embed the input line and secrets in a codeblock. Report only
    // a bounded numeric line, never the parser's message or raw configuration.
    const line = error && typeof error === "object" && "line" in error ? error.line : null;
    return { ok: false, problem: typeof line === "number" && Number.isSafeInteger(line) && line > 0
      ? `line ${line}: malformed TOML or unsafe key` : "malformed TOML or unsafe key" };
  }
  const scan = scanTomlStatements(source.split(/\r?\n/));
  return scan.problem ? { ok: false, problem: scan.problem } : { ok: true };
}

// ---------------------------------------------------------------------------- driver

export interface WriteOptions {
  /** Create the parent directory when the config does not exist yet. */
  create?: boolean;
  /** Skip the backup (used by tests that assert on backup behaviour explicitly). */
  noBackup?: boolean;
  /** Compute and validate the same result without creating files or backups. */
  preview?: boolean;
}

/** Write one agent's config, backing up first when the file exists. */
export function writeAgentConfig(
  filePath: string,
  format: "json" | "toml",
  serverName: string,
  entry: ServerEntry,
  options: WriteOptions = {}
): WriteResult {
  const notes: string[] = [];
  const original = readGroupConfig(filePath);
  const existed = original !== null;

  if (!existed && options.create !== true) {
    return {
      path: filePath,
      changed: false,
      backup: null,
      action: "skipped",
      notes: ["config file does not exist; pass --create to write it"],
    };
  }

  let content: string;
  let changed: boolean;
  let injected: { content: string; changed: boolean; notes: string[] };

  if (format === "toml") {
    // injectTomlServer validates both complete documents before returning.
    injected = injectTomlServer(original, serverName, entry);
  } else {
    injected = injectJsonServer(original, serverName, entry);
  }

  content = injected.content;
  changed = injected.changed;
  notes.push(...injected.notes);

  if (!changed) {
    return { path: filePath, changed: false, backup: null, action: "unchanged", notes };
  }

  if (options.preview) {
    return { path: filePath, changed: true, backup: null, action: existed ? "updated" : "created", notes };
  }

  // Private and named registrations share one file and one lock. A concurrent
  // group edit must never be lost during a private install or package upgrade.
  const backup = withGroupConfigLock(filePath,()=>{
    if (original === null) {
      publishNewGroupConfig(filePath,content);
      return null;
    }
    if (options.noBackup !== true) return publishExistingGroupConfig(filePath,original,content);
    if (readGroupConfig(filePath)!==original) throw new Error("Configuration changed; inspect and retry");
    atomicWrite(filePath,content);
    return null;
  });

  return {
    path: filePath,
    changed: true,
    backup,
    action: existed ? "updated" : "created",
    notes,
  };
}

/** Convenience for tests and for `--dry-run`: does this write change anything? */
export function wouldChange(
  filePath: string,
  format: "json" | "toml",
  serverName: string,
  entry: ServerEntry
): boolean {
  return writeAgentConfig(filePath, format, serverName, entry, { create: true, preview: true }).changed;
}

/** File size, for the summary table. Returns 0 when the file is absent. */
export function fileSize(filePath: string): number {
  return existsSync(filePath) ? statSync(filePath).size : 0;
}

/** A sibling path used by the resolver when nothing exists yet. */
export function siblingPath(filePath: string, name: string): string {
  return join(filePath, "..", name);
}


// ---------------------------------------------------------------------------- named group registration lifecycle

export interface GroupRegistrationInspection {
  state: "absent" | "matching" | "different" | "disabled" | "unreadable";
  detail?: string;
}

type GroupPlan = GroupRegistrationInspection & { original?: string; content?: string };

function isGroupRegistrationName(name: string): boolean {
  const prefix="cortexdb-group-";
  return name.startsWith(prefix) && isValidAgentGroupName(name.slice(prefix.length));
}
function requireGroupRegistrationName(name: string): void {
  // A lifecycle command must never delete the legacy/private cortexdb entry
  // or an arbitrary server name supplied by a caller.
  if (!isGroupRegistrationName(name)) {
    throw new Error("Expected a named CortexDB sharing-group registration");
  }
}
function ownRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function groupRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!ownRecord(value)) throw new Error("Unsupported configuration layout; review manually");
  if (!Object.hasOwn(value, key)) return undefined;
  const found = value[key];
  if (!ownRecord(found)) throw new Error("Unsupported configuration layout; review manually");
  return found;
}
function jsonGroupServers(parsed: unknown, entry: Pick<ServerEntry,"nativeOpenCode">): Record<string, unknown> | undefined {
  if (entry.nativeOpenCode) {
    const mcp = groupRecord(parsed, "mcp");
    if (!mcp) return undefined;
    // V1 mixed into V2 is ambiguous, even when the selected name is missing.
    if (Object.entries(mcp).some(([key, value]) => key !== "servers" && ownRecord(value) &&
        (value.type === "local" || value.type === "remote" || Object.hasOwn(value,"command") || Object.hasOwn(value,"url")))) {
      throw new Error("Unsupported OpenCode configuration layout; review manually");
    }
    return groupRecord(mcp, "servers");
  }
  return groupRecord(parsed, "mcpServers");
}
function isGroupDisabled(value: unknown): boolean {
  return ownRecord(value) && (value.disabled === true || value.enabled === false);
}

/** Remove one object member from already validated JSON without reserializing
 * its siblings (which could round large integers or alter escaped strings). */
function jsonLocations(source: string, target: string[]): {
  range?: [number,number]; token?: [number,number]; objectEnd?: number; objectHasMembers?: boolean;
} {
  let at = 0;
  let range: [number,number] | undefined;
  let token: [number,number] | undefined;
  let objectEnd: number | undefined, objectHasMembers: boolean | undefined;
  const ws = () => { while (at < source.length && /\s/.test(source[at])) at++; };
  function string(): string {
    const start = at++;
    while (at < source.length) {
      const char = source[at++];
      if (char === "\\") at++;
      else if (char === '"') return JSON.parse(source.slice(start,at)) as string;
    }
    throw new Error("Unexpected JSON string");
  }
  function value(path:string[], depth:number) {
    if (depth > 512) throw new Error("Unsupported JSON depth");
    ws();
    const next = source[at];
    if (next === "{") {
      at++;ws();
      let precedingComma: number | undefined;
      let hasMembers = false;
      while (source[at] !== "}") {
        ws();
        hasMembers = true;
        const start = at;
        const key = string();
        ws();if (source[at++] !== ":") throw new Error("Unexpected JSON object");
        ws();
        const valueStart = at;
        const ownPath = [...path,key];
        value(ownPath,depth+1);
        const end = at;
        ws();
        const followingComma = source[at] === "," ? at : undefined;
        if (ownPath.length === target.length && ownPath.every((piece,i) => piece === target[i])) {
          if (range) throw new Error("Ambiguous JSON path");
          token = [valueStart,end];
          range = followingComma !== undefined ? [start,followingComma+1] :
            [precedingComma ?? start,end];
        }
        if (followingComma === undefined) break;
        precedingComma = at++;ws();
      }
      if (path.length === target.length && path.every((piece,i) => piece === target[i])) {
        objectEnd = at; objectHasMembers = hasMembers;
      }
      if (source[at++] !== "}") throw new Error("Unexpected JSON object end");
    } else if (next === "[") {
      at++;ws();
      let index = 0;
      while (source[at] !== "]") {
        value([...path,String(index++)],depth+1);
        ws();
        if (source[at] !== ",") break;
        at++;
      }
      if (source[at++] !== "]") throw new Error("Unexpected JSON array end");
    } else if (next === '"') {string();}
    else while (at < source.length && !/[\s,}\]]/.test(source[at])) at++;
  }
  value([],0);
  return {range,token,objectEnd,objectHasMembers};
}
function removeJsonMember(source: string, target: string[]): string {
  const {range}=jsonLocations(source,target);
  if (!range) throw new Error("Named JSON member was not located");
  return source.slice(0,range[0])+source.slice(range[1]);
}
function insertJsonMember(source:string, target:string[], key:string, value:unknown):string {
  const {objectEnd,objectHasMembers}=jsonLocations(source,target);
  if (objectEnd === undefined) throw new Error("Target JSON object was not located");
  const eol=source.includes("\r\n")?"\r\n":"\n";
  const indent="  ".repeat(target.length+1);
  const rendered=JSON.stringify(value,null,2).replaceAll("\n",eol+indent);
  const addition=(objectHasMembers?",":"")+eol+indent+JSON.stringify(key)+": "+rendered+eol+"  ".repeat(target.length);
  return source.slice(0,objectEnd).trimEnd()+addition+source.slice(objectEnd);
}

/** Re-serializing a parsed profile can silently round 64-bit IDs, even in
 * unrelated Agent history. Keep the original tokens of untouched fields,
 * including custom server settings. Unchanged subtrees are shared by reference. */
function editJsonProfile(original:string|null, before:Record<string,unknown>, after:Record<string,unknown>):string {
  if(!original?.trim())return JSON.stringify(after,null,2)+"\n";
  let content=original;
  function edit(path:string[],oldValue:unknown,newValue:unknown){
    if(Object.is(oldValue,newValue))return;
    if(ownRecord(oldValue)&&ownRecord(newValue)){
      for(const key of Object.keys(oldValue)){
        if(!Object.hasOwn(newValue,key))content=removeJsonMember(content,[...path,key]);
      }
      for(const [key,value] of Object.entries(newValue)){
        if(Object.hasOwn(oldValue,key))edit([...path,key],oldValue[key],value);
        else content=insertJsonMember(content,path,key,value);
      }
    }else if(!isDeepStrictEqual(oldValue,newValue)){
      const {token}=jsonLocations(content,path);
      if(!token)throw new Error("Cannot locate the original Agent setting");
      content=content.slice(0,token[0])+JSON.stringify(newValue)+content.slice(token[1]);
    }
  }
  edit([],before,after);
  if(!isDeepStrictEqual(parseUniqueJson(content),after))throw new Error("Unexpected profile change. Review manually.");
  return content;
}

function refuseGenericGroupConfig(filePath: string): void {
  if (basename(filePath).toLowerCase() === ".mcp.json") throw new Error("Generic .mcp.json can be read by multiple Agents; named group registrations require an independent Agent profile");
}
function readGroupConfig(filePath:string):string | null {
  if (existingConfigMode(filePath) === undefined) return null;
  if (lstatSync(filePath).nlink !== 1) throw new Error("Hard-linked configuration requires manual review");
  const bytes=readBoundedFile(filePath,64*1024*1024,"Agent configuration exceeds 64 MiB"), text=bytes.toString("utf8");
  if (!Buffer.from(text,"utf8").equals(bytes)) throw new Error("Configuration is not valid UTF-8");
  return text;
}
function withGroupConfigLock<T>(filePath:string, fn:()=>T):T {
  const lock = filePath+".cortexdb-group.lock";
  let fd:number;
  try {fd=openSync(lock,"wx",0o600);}
  catch {throw new Error("Configuration is busy or lock cannot be created; inspect and retry");}
  try {closeSync(fd);return fn();}
  finally {unlinkSync(lock);}
}
function publishNewGroupConfig(filePath:string, content:string):void {
  const temporary = filePath+".cortexdb-group-tmp-"+randomUUID();
  let made=false;
  try {
    const fd=openSync(temporary,"wx",0o600);made=true;
    try {writeFileSync(fd,content,"utf8");}finally{closeSync(fd);}
    // Link publishes the fully written regular file only if the destination
    // is still absent (unlike rename, which could clobber a racing creation).
    linkSync(temporary,filePath);
  }finally{if(made)unlinkSync(temporary);}
}
function publishExistingGroupConfig(filePath:string, original:string, content:string):string {
  const unchanged=()=>readGroupConfig(filePath) === original;
  if (!unchanged()) throw new Error("Configuration changed; inspect and retry");
  const backup = backupFile(filePath);
  if (readGroupConfig(backup) !== original || !unchanged()) throw new Error("Configuration changed during backup; inspect and retry");
  atomicWrite(filePath,content);
  return backup;
}

/** Inspect a single file and plan a removal only when the entire registration
 * equals a freshly generated one. Never echo unknown config/env values. */
function planGroupRemoval(filePath: string, format: "json" | "toml", name: string, entry: ServerEntry, source?: string | null): GroupPlan {
  if(name!=="cortexdb") requireGroupRegistrationName(name);
  try {
    refuseGenericGroupConfig(filePath);
    const original = source === undefined ? readGroupConfig(filePath) : source;
    if (original === null) return {state:"absent"};
    if (format === "json") {
      const parsed: unknown = parseUniqueJson(original);
      const servers = jsonGroupServers(parsed, entry);
      if (!servers || !Object.hasOwn(servers, name)) return {state:"absent"};
      const actual = servers[name];
      if (isGroupDisabled(actual)) return {state:"disabled",detail:"The named registration is disabled; review manually"};
      const generated: unknown = parseUniqueJson(injectJsonServer(null,name,entry).content);
      const expected = jsonGroupServers(generated,entry)?.[name];
      if (!isDeepStrictEqual(actual,expected)) return {state:"different",detail:"The named registration differs from the expected generated configuration"};
      const content = removeJsonMember(original,entry.nativeOpenCode ? ["mcp","servers",name] : ["mcpServers",name]);
      delete servers[name];
      if (!isDeepStrictEqual(parsed,parseUniqueJson(content))) return {state:"unreadable",detail:"Removal would change unrelated JSON data"};
      return {state:"matching",original,content};
    }
    if (format !== "toml") return {state:"unreadable",detail:"Unsupported configuration format"};
    if (!validateTomlSnippet(original).ok) return {state:"unreadable",detail:"Malformed or unsupported TOML"};
    const parsed = parseToml(original,TOML_PARSE_OPTIONS);
    const servers = groupRecord(parsed,"mcp_servers");
    if (!servers || !Object.hasOwn(servers,name)) return {state:"absent"};
    const actual = servers[name];
    if (isGroupDisabled(actual)) return {state:"disabled",detail:"The named registration is disabled; review manually"};
    const generated = parseToml(injectTomlServer(null,name,entry).content,TOML_PARSE_OPTIONS);
    const expected = groupRecord(generated,"mcp_servers")?.[name];
    if (!isDeepStrictEqual(actual,expected)) return {state:"different",detail:"The named registration differs from the expected generated configuration"};
    // Even exact logical values must be in an unambiguous editable layout.
    // The injector already rejects colliding inline/dotted/escaped/array tables.
    injectTomlServer(original,name,entry);
    const lines = original.split(/\r?\n/);
    const scan = scanTomlStatements(lines);
    const root = "mcp_servers."+name;
    const ranges: TomlStatement[] = [];
    let section = "";
    let parentExplicit = false;
    for (const statement of scan.statements) {
      if (statement.kind === "table") {
        section = statement.name;
        if (section === "mcp_servers") parentExplicit = true;
        if (section !== root && !section.startsWith(root+".")) continue;
        if (statement.escaped || statement.arrayTable || (section !== root && section !== root+".env")) {
          return {state:"different",detail:"The named TOML table needs manual review"};
        }
      } else if (section !== root && section !== root+".env") continue;
      ranges.push(statement);
    }
    if (!ranges.some(s => s.kind === "table" && s.name === root)) return {state:"different",detail:"Unsupported named TOML layout"};
    // Remove only target statements; preserve standalone comments and whitespace.
    const remove = new Set<number>();
    for (const range of ranges) {
      for (let i=range.start;i<range.end;i++) if (!lines[i].trimStart().startsWith("#")) remove.add(i);
    }
    const content = lines.filter((_,i) => !remove.has(i)).join(original.includes("\r\n") ? "\r\n" : "\n");
    if (!validateTomlSnippet(content).ok) return {state:"unreadable",detail:"Removal would change unsupported TOML"};
    delete servers[name];
    // An implicit parent disappears naturally when its last child is removed.
    if (!Object.keys(servers).length && !parentExplicit) delete (parsed as Record<string,unknown>).mcp_servers;
    const after = parseToml(content,TOML_PARSE_OPTIONS);
    if (!isDeepStrictEqual(parsed,after)) return {state:"unreadable",detail:"Removal would change unrelated TOML data"};
    return {state:"matching",original,content};
  } catch {
    return {state:"unreadable",detail:"Unreadable or unsupported configuration; review manually"};
  }
}

/** Report only state and bounded diagnostics; no config bytes or secrets. */
export function inspectGroupRegistration(filePath: string, format: "json" | "toml", name: string, expectedEntry: ServerEntry): GroupRegistrationInspection {
  const {state,detail} = planGroupRemoval(filePath,format,name,expectedEntry);
  return detail === undefined ? {state} : {state,detail};
}

/** Safely remove one known, exact-match registration without changing another
 * registered client or touching a database. Ambiguity always requires manual review. */
export function removeGroupRegistration(
  filePath: string,
  format: "json" | "toml",
  name: string,
  expectedEntry: ServerEntry,
  options: {preview?: boolean} = {},
): WriteResult {
  requireGroupRegistrationName(name);
  refuseGenericGroupConfig(filePath);
  const perform=():WriteResult=>{
    const plan=planGroupRemoval(filePath,format,name,expectedEntry);
    if(plan.state==="absent") return {path:filePath,changed:false,backup:null,action:"unchanged",notes:["named registration is absent"]};
    if(plan.state!=="matching" || plan.original===undefined || plan.content===undefined) throw new Error(plan.detail??"Named registration requires manual review");
    if(options.preview) return {path:filePath,changed:true,backup:null,action:"updated",notes:["preview: remove exact named registration only"]};
    const backup=publishExistingGroupConfig(filePath,plan.original,plan.content);
    return {path:filePath,changed:true,backup,action:"updated",notes:["removed exact named registration; no database was changed"]};
  };
  if(options.preview) return perform();
  if(existingConfigMode(filePath)===undefined) return {path:filePath,changed:false,backup:null,action:"unchanged",notes:["named registration is absent"]};
  return withGroupConfigLock(filePath,perform);
}

/**
 * Read-only status scan. Parse a profile once, even if an Agent has dozens
 * of groups. Never use this index to authorize a write, removal or launch:
 * those re-read and validate the complete editable layout under their lock.
 */
export function registrationIndex(filePath: string, format: "json" | "toml", flags: Pick<ServerEntry, "nativeOpenCode">) {
  refuseGenericGroupConfig(filePath);
  const source = readGroupConfig(filePath);
  let servers: Record<string, unknown> | undefined;
  const headers = new Set<string>();
  const ambiguous = new Set<string>();
  if (source !== null) {
    if (format === "json") {
      servers = jsonGroupServers(parseUniqueJson(source), flags);
    } else {
      if (!validateTomlSnippet(source).ok) throw new Error("Invalid profile");
      servers = groupRecord(parseToml(source, TOML_PARSE_OPTIONS), "mcp_servers");
      const scan = scanTomlStatements(source.split(/\r?\n/));
      if (scan.problem) throw new Error("Unsupported profile");
      let section = "";
      for (const statement of scan.statements) {
        if (statement.kind === "table") {
          section = statement.name;
          if (!section.startsWith("mcp_servers.")) continue;
          if (statement.escaped || statement.arrayTable) throw new Error("Unsupported server table");
          headers.add(section);
        } else if (section.startsWith("mcp_servers.") && statement.name.includes(".")) {
          ambiguous.add(section.split(".")[1]);
        }
      }
    }
  }
  function inspect(name: string, expected: ServerEntry): GroupRegistrationInspection["state"] {
    if (!servers || !Object.hasOwn(servers, name)) return "absent";
    const value = servers[name];
    if (isGroupDisabled(value)) return "disabled";
    if (format === "toml") {
      const root = "mcp_servers." + name;
      if (!headers.has(root) || !headers.has(root + ".env") || ambiguous.has(name)) return "unreadable";
      const generated = parseToml(renderTomlBlock(name, expected), TOML_PARSE_OPTIONS);
      return isDeepStrictEqual(value, groupRecord(generated,"mcp_servers")?.[name]) ? "matching" : "different";
    }
    const generated = parseUniqueJson(injectJsonServer(null, name, expected).content);
    return isDeepStrictEqual(value, jsonGroupServers(generated, flags)?.[name]) ? "matching" : "different";
  }
  return { present: source !== null, names: Object.keys(servers ?? {}).filter(isGroupRegistrationName).sort(), inspect };
}

/** Inventory only legal named CortexDB groups; never expose other registrations,
 * raw environment values or stored commands. Unknown layouts require manual review. */
export function listGroupRegistrationNames(
  filePath:string,format:"json"|"toml",entry:Pick<ServerEntry,"nativeOpenCode"|"nativeCline"|"nativeCopilot"> = {},
):string[] {
  refuseGenericGroupConfig(filePath);
  try {
    const original=readGroupConfig(filePath);
    if(original===null) return [];
    let servers:Record<string,unknown>|undefined;
    if(format==="json") servers=jsonGroupServers(parseUniqueJson(original),entry);
    else if(format==="toml" && validateTomlSnippet(original).ok) servers=groupRecord(parseToml(original,TOML_PARSE_OPTIONS),"mcp_servers");
    else throw new Error("Unsupported configuration");
    return Object.keys(servers??{}).filter(isGroupRegistrationName).sort();
  } catch {throw new Error("Unreadable or unsupported configuration; review manually");}
}

/** Join only an absent named server or leave an exact existing registration alone.
 * Existing conflicting/disabled/custom registrations are never overwritten. */
export function joinGroupRegistration(
  filePath:string,format:"json"|"toml",name:string,expectedEntry:ServerEntry,
  options:{preview?:boolean;create?:boolean;changeAccess?:boolean}={},
):WriteResult {
  requireGroupRegistrationName(name);
  refuseGenericGroupConfig(filePath);
  const perform=():WriteResult=>{
    const original=readGroupConfig(filePath);
    if(original===null && !options.create) return {path:filePath,changed:false,backup:null,action:"skipped",notes:["config file does not exist; pass --create to write it"]};
    const content=joinGroupContent(filePath,format,name,expectedEntry,original,options.changeAccess);
    if (readGroupConfig(filePath)!==original) throw new Error("Configuration changed; inspect and retry");
    if (content===original) return {path:filePath,changed:false,backup:null,action:"unchanged",notes:["exact named registration already exists"]};
    const action=original===null?"created":"updated";
    if(options.preview) return {path:filePath,changed:true,backup:null,action,notes:["preview: register the named group only"]};
    let backup:string|null=null;
    if(original===null) publishNewGroupConfig(filePath,content);
    else backup=publishExistingGroupConfig(filePath,original,content);
    return {path:filePath,changed:true,backup,action,notes:["registered the named group; no database was changed"]};
  };
  if(options.preview) return perform();
  if(!options.create && existingConfigMode(filePath)===undefined) return {path:filePath,changed:false,backup:null,action:"skipped",notes:["config file does not exist; pass --create to write it"]};
  return withGroupConfigLock(filePath,perform);
}

/** Pure edit used by both single-registration and per-profile batch writes. */
function joinGroupContent(filePath:string,format:"json"|"toml",name:string,expectedEntry:ServerEntry,
  original:string|null,changeAccess=false):string {
  let content:string;
  if(original===null){
    if(format==="json") content=injectJsonServer(null,name,expectedEntry).content;
    else if(format==="toml") content=injectTomlServer(null,name,expectedEntry).content;
    else throw new Error("Unsupported configuration format");
  }else{
    const plan=planGroupRemoval(filePath,format,name,expectedEntry,original);
    if(plan.state==="matching") return original;
    // A role change is one locked, backed-up publication. Compute an
    // in-memory removal only for the exact inverse of the generated role.
    let base=original;
    if (plan.state === "different" && changeAccess) {
      const env = {...expectedEntry.env};
      if (env.CORTEXDB_READ_ONLY === "1") delete env.CORTEXDB_READ_ONLY;
      else env.CORTEXDB_READ_ONLY = "1";
      const previous=planGroupRemoval(filePath,format,name,{...expectedEntry,env},original);
      if(previous.state!=="matching" || previous.original!==original || previous.content===undefined)
        throw new Error("Access change requires an exact managed registration; review manually");
      base=previous.content;
    } else if(plan.state!=="absent") throw new Error(plan.detail??"Conflicting named registration requires manual review");
    if(format==="json") content=injectJsonServer(base,name,expectedEntry).content;
    else if(format==="toml") content=injectTomlServer(base,name,expectedEntry).content;
    else throw new Error("Unsupported configuration format");
  }
  return content;
}

export type ProfileChange = {
  name:string;
  action:"join"|"leave";
  entry:ServerEntry;
  changeAccess:boolean;
};

export type ProfileBatch = {
  path:string;
  format:"json"|"toml";
  changes:ProfileChange[];
};

/** Compose edits in memory. Each changed profile gets one backup and one
 * atomic replacement, irrespective of the number of groups in the batch. */
function planProfile(profile:ProfileBatch) {
  const {path,format,changes}=profile;
  refuseGenericGroupConfig(path);
  const original=readGroupConfig(path);
  let content=original;
  const results:WriteResult[]=[];
  const seen=new Set<string>();
  for (const {name,action,entry,changeAccess} of changes) {
    requireGroupRegistrationName(name);
    if (seen.has(name)) throw new Error("Conflicting changes in one profile");
    seen.add(name);
    const previous=content;
    if (action==="join") {
      if (content===null) throw new Error("Agent config is missing; initialize its profile before joining");
      content=joinGroupContent(path,format,name,entry,content,changeAccess);
    } else {
      const plan=planGroupRemoval(path,format,name,entry,content);
      if (plan.state==="matching"&&plan.content!==undefined) content=plan.content;
      else if (plan.state!=="absent") throw new Error(plan.detail??"Named registration requires manual review");
    }
    results.push({path,changed:content!==previous,backup:null,action:content===previous?"unchanged":"updated",notes:[]});
  }
  return {
    path, results, changed:content!==original,
    publish(){
      if(original!==null&&content!==null&&content!==original){
        const first=results.find(row=>row.changed)!;
        first.backup=publishExistingGroupConfig(path,original,content);
      }
    }
  };
}

/** Preflight the complete plan before publishing any files. Acquire locks
 * in stable order to avoid two overlapping batches partially passing each
 * other. Locks only coordinate CortexDB processes. External edits are still
 * checked immediately before publishing each file. */
export function applyProfileBatch(profiles:ProfileBatch[],preview:boolean,validate:()=>void,
  report:(profile:ProfileBatch,results:WriteResult[])=>void) {
  const plans=profiles.map(planProfile);
  validate();
  const locks=plans.filter(p=>p.changed).map(p=>p.path).sort();
  function run(index:number):void {
    if (!preview && index<locks.length) {
      return withGroupConfigLock(locks[index],()=>run(index+1));
    }
    if(!preview)validate();
    plans.forEach((plan,i)=>{
      if(!preview)plan.publish();
      report(profiles[i],plan.results);
    });
  }
  run(0);
}
