import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import type { ProjectGrant } from "./tenancy.js";

const changes = new Set(["memory_write", "memory_link", "memory_feedback"]);
const maintenance = new Set(["entity_save", "archive", "rollback", "erase", "promote", "route_feedback", "candidate_submit", "candidate_review"]);

export function isProjectMutation(value: unknown): value is string {
  return typeof value === "string" && (changes.has(value) || maintenance.has(value) || value === "write_constraint");
}

/** Accept only server-issued ledger references, never the caller's request_id or arbitrary result data. */
export function auditCommit(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const { id, hash } = value as Record<string, unknown>;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 ||
      typeof hash !== "string" || !/^[0-9]{6,16}-[0-9a-f]{8}$/.test(hash) ||
      !hash.startsWith(String(id).padStart(6, "0") + "-")) return undefined;
  return { id, hash };
}

/** Identify mutations using canonical tool names and trusted operation labels only. */
export function projectMutation(tool: string, input: Record<string, unknown>): string | undefined {
  if (changes.has(tool)) return tool === "memory_write" &&
    (input.is_guardrail || String(input.memory_type) === "CONSTRAINT") ? "write_constraint" : tool;
  if (tool === "memory_manage" && typeof input.op === "string" && maintenance.has(input.op)) return input.op;
  return undefined;
}

export function projectActor(credential: string): string {
  return createHash("sha256").update("cortexdb-project-audit:").update(credential).digest("hex");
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
      actor: projectActor(grant.credential),
      role: grant.role,
      transport,
      operation,
    };
    const record = (stage: "denied" | "started" | "returned" | "failed", commit?: ReturnType<typeof auditCommit>) => {
      appendFileSync(this.file, JSON.stringify({ ...event, commit, at: new Date().toISOString(), stage }) + "\n", {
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
    this.finish(() => record("returned", auditCommit((result as { commit?: unknown } | null)?.commit)));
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
