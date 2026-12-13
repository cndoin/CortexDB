import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import { auditCommit, isProjectMutation } from "../../src/mcp/project-audit.js";

type ProjectEvent = {
  commit?: { id: number; hash: string };
  request?: string;
  at: string;
  actor: string;
  role: "reader" | "writer" | "admin";
  transport: "rest" | "mcp";
  operation: string;
  stage: "started" | "returned" | "failed" | "denied";
};

function eventFor(line: string, tenant: string, project: string): ProjectEvent | null {
  try {
    const event = JSON.parse(line);
    if (!event || event.tenant !== tenant || event.project !== project ||
        !["reader", "writer", "admin"].includes(event.role) ||
        !["rest", "mcp"].includes(event.transport) ||
        !["started", "returned", "failed", "denied"].includes(event.stage) ||
        !isProjectMutation(event.operation) || typeof event.at !== "string" ||
        !Number.isFinite(Date.parse(event.at)) || typeof event.actor !== "string" || !/^[a-f0-9]{64}$/.test(event.actor)) return null;
    const { at, role, transport, operation, stage } = event;
    const request = typeof event.request_id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(event.request_id)
      ? event.request_id.slice(0, 8) : undefined;
    const commit = stage === "returned" ? auditCommit(event.commit) : undefined;
    return { ...(request && { request }), ...(commit && { commit }), at, actor: event.actor.slice(0, 12), role, transport, operation, stage };
  } catch {
    return null;
  }
}

export function projectActivity(database: string) {
  const configPath = process.env.CORTEXDB_TENANCY_FILE;
  if (!configPath) return { status: "unconfigured" };
  try {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    if (typeof config.root !== "string" || typeof config.auditLog !== "string" || !config.auditLog.toLowerCase().endsWith(".jsonl")) {
      return { status: "unconfigured" };
    }

    const configDirectory = dirname(resolve(configPath));
    const root = resolve(configDirectory, config.root);
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return { status: "unconfigured" };
    const location = relative(realpathSync(root), realpathSync(database)).split(sep);
    const tenant = /^tenant-([a-z0-9][a-z0-9_-]{0,62})$/.exec(location[0])?.[1];
    const project = /^project-([a-z0-9][a-z0-9_-]{0,62})$/.exec(location[1])?.[1];
    if (!tenant || !project || location.length !== 3 || location[2] !== "memory.db" ||
        !Array.isArray(config.projects) || !config.projects.some((entry: { tenant?: string; project?: string } | null) =>
          entry?.tenant === tenant && entry?.project === project)) {
      return { status: "unconfigured" };
    }

    const file = resolve(configDirectory, config.auditLog);
    const fileInfo = statSync(file, { throwIfNoEntry: false });
    if (!fileInfo) return { status: "ready", events: [] };
    if (!fileInfo.isFile()) return { status: "unavailable" };
    const handle = openSync(file, "r");
    try {
      const size = fstatSync(handle).size;
      const offset = Math.max(0, size - 256 * 1024);
      const buffer = Buffer.alloc(size - offset);
      const read = readSync(handle, buffer, 0, buffer.length, offset);
      const source = buffer.toString("utf8", 0, read);
      const lines = source.split("\n").slice(offset > 0 ? 1 : 0, -1);
      const events: ProjectEvent[] = [];
      for (let index = lines.length - 1; index >= 0 && events.length < 30; index--) {
        const event = eventFor(lines[index], tenant, project);
        if (event) events.push(event);
      }
      return { status: "ready", events };
    } finally {
      closeSync(handle);
    }
  } catch {
    return { status: "unavailable" };
  }
}
