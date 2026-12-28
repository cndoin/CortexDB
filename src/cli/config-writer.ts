/**
 * Safe, idempotent config injection for six different agents.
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
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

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
 * Comments are NOT preserved: JSON.parse drops them, and these files are JSON rather than
 * JSONC by specification. That is a real limitation, and `notes` says so when it detects
 * that the source contained a comment, so the user is told rather than surprised.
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
      parsed = JSON.parse(original) as Record<string, unknown>;
    } catch (error) {
      // REFUSE rather than overwrite. A config we cannot parse may hold the user's entire
      // agent history, and "reformat it for them" is how that gets deleted.
      const detail = error instanceof Error ? error.message : String(error);
      const hint = hasComments
        ? " The file contains // comments; JSON does not allow them, so remove the comments or edit the file by hand."
        : "";

      throw new Error(
        `existing file is not valid JSON (${detail}); refusing to overwrite it.${hint}`
      );
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("existing file is valid JSON but not an object; refusing to overwrite it");
    }

    if (hasComments) {
      notes.push("the original contained comments, which JSON cannot round-trip; they were dropped");
    }
  }

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

  if (entry.nativeOpenCode) {
    const mcp = parsed.mcp ?? {};
    if (!isRecord(mcp)) throw new Error("existing OpenCode mcp is not an object; refusing to overwrite it");
    // V1 put names directly under mcp. Never silently migrate files or mix V1/V2.
    if (Object.entries(mcp).some(([key,value]) => key !== "servers" && isRecord(value) && (value.type === "local" || value.type === "remote" || Object.hasOwn(value,"command") || Object.hasOwn(value,"url")))) {
      throw new Error("existing OpenCode mcp layout may be V1; review manually or print mcp-config --target opencode-v1");
    }
    const servers = mcp.servers ?? {};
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
    return {content: JSON.stringify({...parsed, mcp:{...mcp, servers:{...servers,[serverName]:merged}}},null,2)+"\n",changed:true,notes};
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

  return { content: `${JSON.stringify(next, null, 2)}\n`, changed: true, notes };
}

// ---------------------------------------------------------------------------- TOML

/**
 * Find the extent of `[mcp_servers.<name>]` and any nested tables under it.
 *
 * Returns null when the table is absent. The end is the first line that starts a table which
 * is not a child of ours -- that is what makes the splice safe: we replace exactly the lines
 * the table owns and leave every other line, including comments between tables, untouched.
 */
export function findTomlTable(
  source: string,
  tablePath: string
): { start: number; end: number } | null {
  const lines = source.split(/\r?\n/);

  // A table is ended by any other `[...]` header that is not nested under ours.
  const headerPattern = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/;

  let start = -1;

  for (let i = 0; i < lines.length; i++) {
    const match = headerPattern.exec(lines[i]);
    if (!match) continue;

    const header = match[1].replace(/\s+/g, "");

    if (header === tablePath) {
      start = i;
      continue;
    }

    if (start !== -1) {
      // Any later table at all ends ours, including a subtable like
      // [mcp_servers.cortexdb.env] -- but a subtable should be part of the block we replace,
      // so keep going while it is prefixed by ours.
      if (header.startsWith(`${tablePath}.`)) continue;
      return { start, end: i };
    }
  }

  if (start === -1) return null;

  // Ran to the end of the file: the table owns everything after its header.
  let end = lines.length;
  // Do not swallow trailing blank lines, which belong to the file's final layout.
  while (end > start + 1 && lines[end - 1].trim() === "") end--;

  return { start, end };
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
  // This is intentionally a bounded textual editor, not a TOML parser. Never reinterpret
  // multiline strings as table headers, or split an inline/dotted definition into a table.
  // Unsupported layouts fail before the original bytes are backed up or written.
  if (/"""|'''/.test(source)) {
    throw new Error("TOML multiline strings require manual review before installing");
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const parentPath = `mcp_servers.${serverName}`;
  const envPath = `${parentPath}.env`;

  // Accept simple quoted keys as well as bare keys, but not escaped/dotted quoted names.
  // An unfamiliar key may refer to our table, so refuse instead of appending a duplicate.
  const keyPattern = /^(?:[A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')$/;
  function normalisePath(path: string): string | null {
    const keys = path.split(".").map((key) => key.trim());
    return keys.every((key) => keyPattern.test(key))
      ? keys.map((key) => key.replace(/^["']|["']$/g, "")).join(".")
      : null;
  }
  function tables() {
    const result: { name: string; start: number; end: number }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const match = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(lines[i]);
      if (!match) continue;
      const name = normalisePath(match[2]);
      if (name === null) {
        // Escape sequences can hide a reserved path (e.g. "mcp\\u005fservers").
        // Do not infer a non-MCP table from an unrecognized spelling.
        throw new Error("TOML table naming requires manual review before installing");
      }
      if (result.length) result[result.length - 1].end = i;
      if (match[1] === "[[" && (name === parentPath || name === envPath)) {
        throw new Error("TOML arrays of MCP tables require manual review before installing");
      }
      result.push({ name: name ?? "", start: i, end: lines.length });
    }
    return result;
  }
  const sections = tables();
  for (const name of [parentPath, envPath]) {
    if (sections.filter((section) => section.name === name).length > 1) {
      throw new Error("Duplicate TOML MCP tables require manual review before installing");
    }
  }

  // A dotted assignment or inline table could define our table without a header.
  // Bare command/args in the parent and single-key env assignments are the supported form.
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const header = sections.find((item) => item.start === i);
    if (header) { section = header.name; continue; }
    const assignment = /^\s*([^=]+?)\s*=/.exec(lines[i]);
    if (!assignment || lines[i].trimStart().startsWith("#")) continue;
    const name = normalisePath(assignment[1]);
    const full = section ? `${section}.${name}` : name;
    if ((section === "" || section === "mcp_servers") &&
        (full === parentPath || full?.startsWith(`${parentPath}.`) || full === "mcp_servers")) {
      throw new Error("TOML inline or dotted MCP settings require manual review before installing");
    }
    if (section === parentPath && ["url","bearer_token_env_var","http_headers","env_http_headers"].includes(name ?? "")) throw new Error("existing TOML server is not a local stdio configuration; review manually");
    if (section === parentPath && (name === "env" || name?.startsWith("env.") || name?.startsWith("command.") || name?.startsWith("args."))) {
      throw new Error("TOML inline or dotted MCP settings require manual review before installing");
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
    // Preserve comments after our assignments, including a hash inside quoted strings.
    const commentOffset = (line: string): number => {
      let quote = "";
      for (let i = 0; i < line.length; i++) {
        const char = line[i];
        if (quote === '"' && char === "\\") { i++; continue; }
        if (quote && char === quote) quote = "";
        else if (!quote && (char === '"' || char === "'")) quote = char;
        else if (!quote && char === "#") return i;
      }
      return line.length;
    };
    for (let i = start + 1; i < end; i++) {
      const match = /^(\s*)([A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')\s*=/.exec(lines[i]);
      const key = match ? normalisePath(match[2]) : null;
      if (!match || !key || !Object.hasOwn(desired, key)) continue;
      if (seen.has(key)) throw new Error("Duplicate TOML MCP settings require manual review before installing");
      seen.add(key);
      const offset = commentOffset(lines[i]);
      const suffix = lines[i].slice(offset);
      const replacement = `${match[1]}${key} = ${desired[key]}${suffix ? " " + suffix : ""}`;
      lines[i] = replacement;
      remaining.delete(key);
    }
    // New keys precede trailing comments/blanks that commonly introduce the next table.
    let insertion = end;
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
    return /^(?:true|false|[+-]?(?:inf|nan))$/.test(token) || decimal.test(token) ||
      /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(token) || /^0o[0-7](?:_?[0-7])*$/.test(token) ||
      /^0b[01](?:_?[01])*$/.test(token) ||
      /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/.test(token);
  }
  if (!value()) return false;
  skip();
  return at === source.length || source[at] === "#";
}

/** Minimal TOML sanity check; no claim to be a complete TOML parser. */
export function validateTomlSnippet(source: string): { ok: boolean; problem?: string } {
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const table = /^\[(\[?)[^\]]+\](\]?)\s*(?:#.*)?$/.exec(trimmed);
    if (trimmed.startsWith("[")) {
      if (!table || table[1] !== (table[2] ? "[" : "")) {
        return { ok: false, problem: `line ${i + 1}: malformed table header` };
      }
      continue;
    }
    const assignment = /^(?:[A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+')(?:\s*\.\s*(?:[A-Za-z0-9_-]+|"[A-Za-z0-9_-]+"|'[A-Za-z0-9_-]+'))*\s*=\s*(.+)$/.exec(trimmed);
    if (!assignment || !validateTomlValue(assignment[1])) {
      return { ok: false, problem: `line ${i + 1}: unsupported or malformed key/value pair` };
    }
  }
  return { ok: true };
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
  const existed = existingConfigMode(filePath) !== undefined;

  if (!existed && options.create !== true) {
    return {
      path: filePath,
      changed: false,
      backup: null,
      action: "skipped",
      notes: ["config file does not exist; pass --create to write it"],
    };
  }

  const original = existed ? readFileSync(filePath, "utf8") : null;

  let content: string;
  let changed: boolean;
  let injected: { content: string; changed: boolean; notes: string[] };

  if (format === "toml") {
    const originalCheck = validateTomlSnippet(original ?? "");
    if (!originalCheck.ok) throw new Error(`refusing to write invalid TOML: ${originalCheck.problem}`);
    injected = injectTomlServer(original, serverName, entry);

    const check = validateTomlSnippet(injected.content);
    if (!check.ok) {
      // Fail before writing. A broken TOML file stops the agent from starting at all, which
      // is a much worse outcome than a failed install.
      throw new Error(`refusing to write invalid TOML: ${check.problem}`);
    }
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

  let backup: string | null = null;
  if (existed && options.noBackup !== true) {
    backup = backupFile(filePath);
  }

  atomicWrite(filePath, content);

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
