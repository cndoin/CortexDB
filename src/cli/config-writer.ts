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
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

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
  copyFileSync(filePath, backup);
  return backup;
}

/**
 * Write via a temporary file and rename.
 *
 * A half-written config is a broken agent, and a crash mid-write is exactly when the user is
 * least able to diagnose it. `rename` is atomic on the same filesystem, so the file is either
 * the old content or the new one.
 */
export function atomicWrite(filePath: string, content: string): void {
  const temporary = `${filePath}.cortexdb-tmp-${process.pid}`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8" });
    renameSync(temporary, filePath);
  } catch (error) {
    if (existsSync(temporary)) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort: the rename failure is the interesting one.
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

  const servers = parsed.mcpServers;

  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new Error("existing `mcpServers` is not an object; refusing to overwrite it");
  }

  const existingServers = (servers ?? {}) as Record<string, unknown>;
  const previous = existingServers[serverName];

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
  const tablePath = `mcp_servers.${serverName}`;
  const block = renderTomlBlock(serverName, entry);

  const existing = findTomlTable(source, tablePath);

  if (existing !== null) {
    const lines = source.split(/\r?\n/);
    const current = lines.slice(existing.start, existing.end).join("\n");

    if (current.trim() === block.trim()) {
      return { content: source, changed: false, notes };
    }

    const before = lines.slice(0, existing.start);
    const after = lines.slice(existing.end);
    const joined = [...before, ...block.split("\n"), ...after].join("\n");

    return { content: ensureTrailingNewline(joined), changed: true, notes };
  }

  // No existing table: append. A blank line before it keeps the file readable and, more
  // importantly, keeps our header from being glued onto the last line of a preceding table.
  const trimmed = source.replace(/\s+$/, "");
  const separator = trimmed.length === 0 ? "" : "\n\n";
  const content = `${trimmed}${separator}${block}\n`;

  return { content, changed: true, notes };
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

/**
 * Minimal TOML sanity check for the block we are about to write.
 *
 * Not a parser. It exists because a splice that produces a syntactically broken file should
 * fail before it reaches disk, and because the braces-and-quotes mistakes are the ones that
 * actually happen: an unescaped backslash in a Windows path, or a key with no value.
 */
export function validateTomlSnippet(source: string): { ok: boolean; problem?: string } {
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("[")) {
      if (!/^\[\[?[^\]]+\]\]?$/.test(trimmed.replace(/\s+#.*$/, ""))) {
        return { ok: false, problem: `line ${i + 1}: malformed table header: ${trimmed}` };
      }
      continue;
    }

    if (!/^[A-Za-z0-9_.-]+\s*=\s*.+$/.test(trimmed)) {
      return { ok: false, problem: `line ${i + 1}: not a key/value pair: ${trimmed}` };
    }

    // A basic string must not contain an unescaped backslash that we failed to double.
    const value = trimmed.slice(trimmed.indexOf("=") + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      const inner = value.slice(1, -1);
      const unescaped = /(^|[^\\])(\\\\)*\\$/.test(inner);
      if (unescaped) {
        return { ok: false, problem: `line ${i + 1}: trailing backslash escapes the quote` };
      }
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
  const existed = existsSync(filePath);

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
  const original = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;
  const injected =
    format === "toml"
      ? injectTomlServer(original, serverName, entry)
      : injectJsonServer(original, serverName, entry);
  return injected.changed;
}

/** File size, for the summary table. Returns 0 when the file is absent. */
export function fileSize(filePath: string): number {
  return existsSync(filePath) ? statSync(filePath).size : 0;
}

/** A sibling path used by the resolver when nothing exists yet. */
export function siblingPath(filePath: string, name: string): string {
  return join(filePath, "..", name);
}
