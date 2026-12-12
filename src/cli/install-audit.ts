import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { WriteResult } from "./config-writer.js";

export function createInstallAudit(filename: string, reportFailure: () => void) {
  const path = resolve(filename);
  if (extname(path).toLowerCase() !== ".jsonl") throw new Error("--audit-log must name a JSON Lines file");
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) throw new Error("--audit-log must be a regular file");

  function append(event: object): void {
    const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
      constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("--audit-log must be a regular file");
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
