import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ProjectGrant } from "./tenancy.js";

const changes = new Set(["memory_write", "memory_link", "memory_feedback"]);
const maintenance = new Set(["archive", "rollback", "erase", "promote", "route_feedback", "candidate_submit", "candidate_review"]);

/** Identify mutations using canonical tool names and trusted operation labels only. */
export function projectMutation(tool: string, input: Record<string, unknown>): string | undefined {
  if (changes.has(tool)) return tool === "memory_write" &&
    (input.is_guardrail || input.memory_type === "CONSTRAINT") ? "write_constraint" : tool;
  if (tool === "memory_manage" && typeof input.op === "string" && maintenance.has(input.op)) return input.op;
  return undefined;
}

export class ProjectAudit {
  constructor(private readonly file: string) {}

  async run<T>(
    grant: ProjectGrant,
    transport: "rest" | "mcp",
    operation: string | undefined,
    allowed: boolean,
    invoke: () => Promise<T>,
  ): Promise<T | undefined> {
    if (!operation) return allowed ? invoke() : undefined;
    const event = {
      request_id: randomUUID(),
      tenant: grant.tenant,
      project: grant.project,
      actor: createHash("sha256").update("cortexdb-project-audit:").update(grant.credential).digest("hex"),
      role: grant.role,
      transport,
      operation,
    };
    const record = (stage: "denied" | "started" | "returned" | "failed") => {
      appendFileSync(this.file, JSON.stringify({ ...event, at: new Date().toISOString(), stage }) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
    };
    if (!allowed) {
      this.finish(() => record("denied"));
      return undefined;
    }
    // An opted-in log must accept the attempt before the handler can mutate data.
    try {
      record("started");
    } catch {
      throw new Error("Project audit log unavailable");
    }
    let result: T;
    try {
      result = await invoke();
    } catch (error) {
      this.finish(() => record("failed"));
      throw error;
    }
    this.finish(() => record("returned"));
    return result;
  }

  private finish(record: () => void): void {
    try {
      record();
    } catch {
      // Returning the handler's original result prevents a retry of an already committed change.
      process.stderr.write("cortexdb: could not finish a project audit event\n");
    }
  }
}
