import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { WriteResult } from "./config-writer.js";

/** Resolve aliases through existing parents, even if the final leaf has not been created. */
function canonicalPath(filename: string): string {
  const path = resolve(filename);
  function existingParent(candidate: string, visitedLinks = new Set<string>()): string {
    try {
      return realpathSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
      const entry = lstatSync(candidate, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) {
        if (visitedLinks.has(candidate)) throw new Error("Cannot resolve audit comparison path: symbolic link loop");
        visitedLinks.add(candidate);
        return existingParent(resolve(dirname(candidate), readlinkSync(candidate)), visitedLinks);
      }
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      return join(existingParent(parent, visitedLinks), basename(candidate));
    }
  }
  const canonical = existingParent(path);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function createInstallAudit(filename: string, reportFailure: () => void, protectedPaths: readonly string[] = []) {
  const path = resolve(filename);
  if (extname(path).toLowerCase() !== ".jsonl") throw new Error("--audit-log must name a JSON Lines file");

  /** Reject before any write to a config, database or audit log. Also repeat at append time. */
  function assertSeparateFile() {
    const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error("--audit-log must be a regular file, not a symbolic link");
    const canonical = canonicalPath(path);
    for (const target of protectedPaths) {
      if (canonical === canonicalPath(target)) throw new Error("--audit-log must be separate from the selected configuration and database files");
      const targetStat = statSync(target, { bigint: true, throwIfNoEntry: false });
      if (entry && targetStat && entry.dev === targetStat.dev && entry.ino === targetStat.ino) {
        throw new Error("--audit-log must be separate from the selected configuration and database files (linked alias)");
      }
    }
    // A hard-linked audit path can also modify files outside the selected configs.
    if (entry && entry.nlink !== 1n) throw new Error("--audit-log must not be a hard-linked file");
  }

  assertSeparateFile();

  function append(event: object): void {
    assertSeparateFile();
    const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
      constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const opened = fstatSync(fd, {bigint: true});
      const named = lstatSync(path, {bigint: true, throwIfNoEntry: false});
      if (!opened.isFile() || opened.nlink !== 1n || !named?.isFile()
          || opened.dev !== named.dev || opened.ino !== named.ino) {
        throw new Error("--audit-log must be a regular file with exactly one link");
      }
      // No TOCTOU guarantee against concurrent malicious path replacement; this additionally
      // prevents a stale preflight from being used to append into an already linked file.
      assertSeparateFile();
      appendFileSync(fd, JSON.stringify({ ...event, at: new Date().toISOString() }) + "\n", "utf8");
    } finally {
      closeSync(fd);
    }
  }

  return (target: string, configPath: string, write: () => WriteResult): WriteResult => {
    const event = { request_id: randomUUID(), command: "install", target, path: configPath };
    append({ ...event, stage: "started" });
    const finish = (result: { stage: "finished"; action: WriteResult["action"]; backup: string | null } | { stage: "failed" }) => {
      try {
        append({ ...event, ...result });
      } catch {
        reportFailure();
      }
    };
    let result: WriteResult;
    try {
      result = write();
    } catch (error) {
      finish({ stage: "failed" });
      throw error;
    }
    finish({ stage: "finished", action: result.action, backup: result.backup });
    return result;
  };
}
