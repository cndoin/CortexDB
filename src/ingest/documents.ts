/**
 * Bulk document import: read many files, extract candidates, write nothing.
 *
 * WHY THIS EXISTS. Module 10 says CortexDB currently depends on an agent choosing to call a write tool. The way out of that is
 * not a smarter agent -- it is letting a user point at the documents they already have. A repository's `docs/`, a folder of
 * meeting notes, a changelog: those are the project's real memory and nobody is going to retype them.
 *
 * WHY CANDIDATES, AGAIN. This reuses the same asymmetry as `op=capture` and `op=import-git`: extraction produces
 * `CapturedCandidate`s with a confidence and the pattern that matched, and promotion stays a separate evidenced act. A bulk
 * import that wrote facts would turn a directory of stale READMEs into beliefs with the same standing as something the user
 * said.
 *
 * WHY IT DOES NOT FOLLOW SYMLINKS. A symlinked directory can point anywhere on the machine, and an importer that follows them
 * turns "import my docs folder" into "read the whole filesystem". The walk uses `withFileTypes` and skips links, so the scope is
 * what the user named.
 *
 * WHY THE SIZE CAP IS NOT CONFIGURABLE UPWARD. A single 200 MB generated file would dominate the candidate list and take longer
 * than the user expects; the cap reports the skip rather than silently truncating, because a silent truncation looks like the
 * file was small.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

import { extractCandidates, type CapturedCandidate } from "../engine/learning.js";
import { screenForStorage } from "../engine/redact.js";
import { extractLogCandidates } from "./logs.js";

/** Extensions read as text. Anything else is skipped and reported. */
const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".log",
  ".rst",
  ".adoc",
  ".org",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".csv",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".cs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".sh",
  ".ps1",
  ".sql",
]);

export interface DocumentImportOptions {
  /** Files or directories to read. A directory is walked recursively. */
  paths: string[];
  /** Files larger than this are skipped and reported. Defaults to 1 MiB. */
  maxFileBytes?: number;
  /** Directory names never descended into. Defaults to the usual dependency and VCS directories. */
  skipDirectories?: string[];
  /** How many files to read at most. Defaults to 500. */
  maxFiles?: number;
  /** Absolute paths owned by the caller and omitted from discovery. */
  excludedPaths?: string[];
  /** Clock for `captured_at`. */
  now?: number;
}

/** Resolve aliased ancestors while leaving the final component for the walker's symlink check. */
export function resolveCapturePath(input: string): string {
  const absolute = resolve(input);
  const suffix = [basename(absolute)];
  let ancestor = dirname(absolute);
  while (true) {
    try {
      return join(realpathSync(ancestor), ...suffix);
    } catch {
      const parent = dirname(ancestor);
      if (parent === ancestor) return absolute;
      suffix.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

export function isRichDocument(path: string): boolean {
  const extension = extname(path).toLowerCase();
  return extension === ".pdf" || extension === ".docx" || extension === ".html" || extension === ".htm";
}

export interface SkippedFile {
  path: string;
  reason: string;
}

export interface DocumentImportResult {
  /** Files actually read, relative to the working directory where possible. */
  read: string[];
  /** Files considered and not read, each with the reason. Never silently dropped. */
  skipped: SkippedFile[];
  candidates: CapturedCandidate[];
  /** Set when the whole call could not run; `read` and `candidates` are then empty. */
  error?: string;
}

/**
 * Remove fenced code blocks (``` or ~~~, at least three) from a document, keeping everything else.
 *
 * The fence lines themselves are removed too. An unclosed fence consumes the rest of the file, which is the correct reading of
 * malformed Markdown and is also the safe one: the alternative is treating a broken fence as prose for the remainder.
 */
export function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === undefined) {
      if (marker !== null) {
        fence = marker[1];
        continue;
      }
      out.push(line);
    } else if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length) {
      // Closing fence: same character, at least as long. A longer fence inside a shorter block does not close it.
      fence = undefined;
    }
  }
  return out.join("\n");
}

const DEFAULT_SKIP = ["node_modules", ".git", "dist", "build", ".next", "coverage", "vendor", "__pycache__", ".venv"];

/**
 * Walk `paths` and return the files that would be read.
 *
 * Exported separately so a caller can preview a large import without reading a byte of content -- which is what a `--dry-run`
 * needs, and what a user pointing at a directory actually wants to know first.
 */
export function listDocuments(
  options: Pick<DocumentImportOptions, "paths" | "skipDirectories" | "maxFiles" | "excludedPaths"> & { includeRich?: boolean },
): { files: string[]; skipped: SkippedFile[] } {
  const skip = new Set(options.skipDirectories ?? DEFAULT_SKIP);
  const maxFiles = Math.max(1, options.maxFiles ?? 500);
  const excluded = new Set(options.excludedPaths);
  const files: string[] = [];
  const skipped: SkippedFile[] = [];

  const consider = (path: string): void => {
    const extension = extname(path).toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension) && !(options.includeRich && isRichDocument(path))) {
      skipped.push({ path, reason: `not a text format (${extension || "no extension"})` });
      return;
    }
    if (files.length >= maxFiles) {
      skipped.push({ path, reason: `file cap of ${maxFiles} reached` });
      return;
    }
    files.push(path);
  };

  const walk = (path: string, depth: number): void => {
    if (excluded.has(path)) return;
    // A depth bound as well as a file cap: a directory cycle cannot happen without symlinks (which are skipped), but a very deep
    // tree would otherwise recurse until the stack gives out, and a stack overflow inside an import reports nothing useful.
    if (depth > 32) {
      skipped.push({ path, reason: "directory nesting deeper than 32" });
      return;
    }
    let info;
    try {
      info = lstatSync(path);
    } catch {
      skipped.push({ path, reason: "does not exist or cannot be read" });
      return;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path, reason: "symlink, not followed" });
      return;
    }
    if (info.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(path, { withFileTypes: true });
      } catch {
        skipped.push({ path, reason: "directory cannot be listed" });
        return;
      }
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        // `entry.isSymbolicLink()` is the check that keeps the walk inside what the user named.
        if (entry.isSymbolicLink()) {
          skipped.push({ path: join(path, entry.name), reason: "symlink, not followed" });
          continue;
        }
        if (entry.isDirectory() && skip.has(entry.name)) continue;
        walk(join(path, entry.name), depth + 1);
      }
      return;
    }
    if (info.isFile()) consider(path);
    else skipped.push({ path, reason: "not a regular file" });
  };

  for (const path of options.paths) walk(resolve(path), 0);
  return { files, skipped };
}

export function extractFileCandidates(
  text: string, label: string, now: number, format?: "log", seen = new Set<string>(),
): CapturedCandidate[] {
  const extracted = format === "log"
    ? extractLogCandidates(text, label, now)
    : extractCandidates(stripFencedCode(text), label, { now });
  const candidates: CapturedCandidate[] = [];
  for (const candidate of extracted) {
    const screened = screenForStorage(candidate.content);
    if (screened.refuse) continue;
    const key = screened.content.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ ...candidate, content: `${label}: ${screened.content}` });
  }
  return candidates;
}

/**
 * Read the listed documents and extract candidates.
 *
 * Each candidate's content is prefixed with the file it came from, for the same reason the git import prefixes the sha: a
 * reviewer must be able to open the source, and promotion must be able to cite it.
 */
export function importDocuments(options: DocumentImportOptions): DocumentImportResult {
  if (options.paths.length === 0) {
    return { read: [], skipped: [], candidates: [], error: "no paths were given" };
  }
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
  const now = options.now ?? Date.now();
  const { files, skipped } = listDocuments(options);

  const read: string[] = [];
  const candidates: CapturedCandidate[] = [];
  const seen = new Set<string>();
  const cwd = process.cwd();

  for (const path of files) {
    let bytes: number;
    try {
      const entry = lstatSync(path);
      if (!entry.isFile()) {
        skipped.push({ path, reason: "not a regular file" });
        continue;
      }
      bytes = entry.size;
    } catch {
      skipped.push({ path, reason: "vanished between listing and reading" });
      continue;
    }
    if (bytes > maxFileBytes) {
      skipped.push({ path, reason: `${bytes} bytes exceeds the ${maxFileBytes}-byte cap` });
      continue;
    }

    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      skipped.push({ path, reason: `read failed: ${(error as Error).message.slice(0, 60)}` });
      continue;
    }
    // A file with NUL bytes in the first kilobyte is binary with a text extension -- a minified bundle, a mislabelled asset.
    // `readFileSync(..., "utf8")` does not throw on it; it returns replacement characters, which then look like content.
    if (text.slice(0, 1024).includes("\u0000")) {
      skipped.push({ path, reason: "contains NUL bytes; treated as binary" });
      continue;
    }

    read.push(relative(cwd, path) || path);
    const label = relative(cwd, path) || path;

    // FENCED CODE IS STRIPPED BEFORE EXTRACTION, and this is a real noise source rather than a nicety. A fenced block in a design
    // document contains measured output, shell transcripts and JSON; the extractor sees "a configuration value" in
    // `archive: archived=1` and produces a candidate that reads as a fact about the project when it is a line of log.
    //
    // Stripped rather than the whole file skipped: a document that is 90% prose with one code block should still yield its prose.
    // Indented code blocks are left alone, because a four-space indent is also how nested lists are written and guessing wrong
    // would delete real content.
    const format = extname(path).toLowerCase() === ".log" ? "log" : undefined;
    candidates.push(...extractFileCandidates(text, label, now, format, seen));
  }

  return {
    read,
    skipped,
    // Highest confidence first, ties broken by text, so two runs over the same tree agree.
    candidates: candidates.sort((a, b) => b.confidence - a.confidence || a.content.localeCompare(b.content)),
  };
}
