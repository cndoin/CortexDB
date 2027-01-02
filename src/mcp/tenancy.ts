import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { SchemaLockBusy } from "../storage/operation-errors.js";
import { writerWaitMs } from "../storage/write-admission.js";
import { lstatSync, mkdirSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { dirname, join, resolve } from "node:path";
import { lowMemoryFromEnv, MemoryService } from "../storage/service.js";
import { ENCRYPTION_IMPLIED_OPTIONS, resolveEncryption } from "../storage/encryption-policy.js";
import { embeddingStorage } from "../storage/embedding-codec.js";
import { databaseFileKey } from "../storage/database-connection.js";
import { loadLocalModel, memoiseWithReset, seedModeFromEnv, shouldPrepareModel } from "./bootstrap.js";
import { readBoundedFile } from "../ingest/bounded-file.js";
import { ProjectAudit, projectMutation } from "./project-audit.js";

export type ProjectRole = "reader" | "writer" | "admin";
export interface ProjectGrant {
  readonly tenant: string;
  readonly project: string;
  readonly role: ProjectRole;
  /** Hash of the credential, also used to bind MCP sessions and rate limits. */
  readonly credential: string;
  readonly requireReview?: true;
}

export const projectIdentifier = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const roles = new Set(["reader", "writer", "admin"]);
const readerTools = new Set(["memory_search", "memory_context", "memory_history", "memory_verify"]);
const writerTools = new Set(["memory_write", "memory_link", "memory_feedback"]);
const readerOps = new Set(["entity_list", "task_history", "stats", "capture", "retention", "conflicts", "related", "rollback_preview"]);
const adminOps = new Set(["entity_save", "archive", "rollback", "erase", "route_feedback", "candidate_list", "candidate_review"]);

/** Explicit allowlist. Host-file ingestion is reserved for the local operator. */
export function permitsProjectTool(role: ProjectRole, tool: string, input: Record<string, unknown>, requireReview = false): boolean {
  if (requireReview && role === "writer" && (tool === "memory_write" || tool === "memory_manage" && input.op === "promote")) return false;
  if (readerTools.has(tool)) return true;
  if (writerTools.has(tool)) {
    if (role === "admin") return true;
    if (role !== "writer") return false;
    return tool !== "memory_write" || (!input.is_guardrail && String(input.memory_type) !== "CONSTRAINT");
  }
  if (tool !== "memory_manage" || typeof input.op !== "string") return false;
  return readerOps.has(input.op) || (role !== "reader" && (input.op === "promote" || input.op === "candidate_submit")) ||
    (role === "admin" && adminOps.has(input.op));
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid tenancy configuration object");
  return value as Record<string, unknown>;
}

function checkedDirectory(path: string, recursive = false): void {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try {
      mkdirSync(path, { recursive, mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  if (!lstatSync(path).isDirectory()) throw new Error("Tenant storage directory must be a real directory");
}

function configStamp(filename: string) {
  const info = lstatSync(filename, { bigint: true });
  if (!info.isFile()) throw new Error("Tenancy configuration requires a regular file");
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export function tenancyText(filename: string) {
  return readBoundedFile(filename, 4 * 1024 * 1024, "Tenancy file exceeds 4 MiB").toString("utf8");
}

export function parseTenancy(filename: string, text: string) {
  const config = object(JSON.parse(text));
  const credentials = new Map<string, ProjectGrant>();
  let auditPath: string | undefined;
  if (typeof config.root !== "string" || !config.root.trim() || !Array.isArray(config.projects) || !config.projects.length) {
    throw new Error("Tenancy configuration requires a storage root and at least one project");
  }
  const root = resolve(dirname(filename), config.root);
  if (config.auditLog !== undefined) {
    if (typeof config.auditLog !== "string" || !config.auditLog.toLowerCase().endsWith(".jsonl")) {
      throw new Error("Tenancy auditLog must name a JSON Lines file");
    }
    const auditFile = resolve(dirname(filename), config.auditLog);
    if (auditFile.toLowerCase() === filename.toLowerCase()) throw new Error("The audit log must be separate from the tenancy file");
    auditPath = auditFile;
  }
  const projects = new Set<string>();
  for (const rawProject of config.projects) {
    const { tenant, project, tokens, requireReview } = object(rawProject);
    if (requireReview !== undefined && typeof requireReview !== "boolean") throw new Error("requireReview must be a boolean");
    if (typeof tenant !== "string" || typeof project !== "string" ||
        !projectIdentifier.test(tenant) || !projectIdentifier.test(project) || !Array.isArray(tokens) || !tokens.length) {
      throw new Error("Each tenancy project requires valid tenant and project identifiers and at least one token");
    }
    const scope = `${tenant}/${project}`;
    if (projects.has(scope)) throw new Error("Duplicate tenancy project");
    projects.add(scope);
    for (const rawToken of tokens) {
      const { sha256, role } = object(rawToken);
      if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || typeof role !== "string" || !roles.has(role)) {
        throw new Error("Each tenancy token requires a lowercase SHA-256 digest and a reader, writer or admin role");
      }
      if (credentials.has(sha256)) throw new Error("Duplicate tenancy token digest");
      credentials.set(sha256, Object.freeze({ tenant, project, role: role as ProjectRole, credential: sha256, ...(requireReview === true ? { requireReview: true as const } : {}) }));
    }
  }
  return { root, auditPath, credentials };
}

export class TenantAccess {
  private readonly filename: string;
  private readonly auditPath: string | undefined;
  private stamp: string | undefined;
  private credentials: Map<string, ProjectGrant>;
  private readonly stores = new Map<string, Promise<MemoryService>>();
  private readonly model;
  private readonly root: string;
  private readonly audit: ProjectAudit | undefined;
  private closing = false;
  private readonly changes = new Set<(active: ReadonlyMap<string, ProjectGrant>) => void>();

  onGrantChange(listener: (active: ReadonlyMap<string, ProjectGrant>) => void) {
    this.changes.add(listener);
    return () => this.changes.delete(listener);
  }

  constructor(file: string, private readonly env: Record<string, string | undefined> = process.env) {
    const filename = resolve(file);
    this.filename = filename;
    this.stamp = configStamp(filename);
    const config = parseTenancy(filename, tenancyText(filename));
    this.credentials = config.credentials;
    this.root = config.root;
    this.auditPath = config.auditPath;
    if (config.auditPath) this.audit = new ProjectAudit(config.auditPath);
    this.model = shouldPrepareModel(env, false) ? memoiseWithReset(() => loadLocalModel(env)) : undefined;
  }

  // A request queued before a rotation must not keep the old privilege at dispatch.
  private refreshGrants(): boolean {
    if (this.closing) return false;
    try {
      const stamp = configStamp(this.filename);
      if (stamp === this.stamp) return true;
      const next = parseTenancy(this.filename, tenancyText(this.filename));
      if (stamp !== configStamp(this.filename) || next.root !== this.root || next.auditPath !== this.auditPath) {
        throw new Error("Storage or audit changes require a service restart");
      }
      for (const [digest, grant] of next.credentials) {
        const old = this.credentials.get(digest);
        if (old && old.tenant === grant.tenant && old.project === grant.project &&
            old.role === grant.role && old.requireReview === grant.requireReview) {
          next.credentials.set(digest, old);
        }
      }
      this.credentials = next.credentials;
      this.stamp = stamp;
      for (const notify of this.changes) notify(this.credentials);
      return true;
    } catch {
      if (this.stamp !== undefined) process.stderr.write("cortexdb: tenancy reload failed, access suspended until configuration is restored or service restarted\n");
      this.credentials.clear();
      if (this.stamp !== undefined) for (const notify of this.changes) notify(this.credentials);
      this.stamp = undefined;
      return false;
    }
  }

  isCurrent(grant: ProjectGrant) {
    return this.refreshGrants() && this.credentials.get(grant.credential) === grant;
  }

  authenticate(headers: IncomingHttpHeaders): ProjectGrant | undefined {
    const header = headers.authorization;
    if (!header?.startsWith("Bearer ") || header.length === 7 || !this.refreshGrants()) return undefined;
    return this.credentials.get(createHash("sha256").update(header.slice(7)).digest("hex"));
  }

  matchesScope(grant: ProjectGrant, headers: IncomingHttpHeaders): boolean {
    const tenant = headers["x-cortexdb-tenant"];
    const project = headers["x-cortexdb-project"];
    return (tenant === undefined || tenant === grant.tenant) && (project === undefined || project === grant.project);
  }

  async runTool<T>(
    grant: ProjectGrant,
    transport: "rest" | "mcp",
    tool: string,
    input: Record<string, unknown>,
    invoke: () => Promise<T>,
  ): Promise<{ allowed: boolean; result?: T }> {
    const allowed = this.isCurrent(grant) && permitsProjectTool(grant.role, tool, input, grant.requireReview);
    const result = this.audit
      ? await this.audit.run(grant, transport, projectMutation(tool, input), allowed, invoke)
      : allowed ? await invoke() : undefined;
    return { allowed, result };
  }

  service(grant: ProjectGrant, signal?: AbortSignal): Promise<MemoryService> {
    // Preserve the synchronous failure contract for an invalid initial grant.
    if (!this.isCurrent(grant)) throw new Error("Project service unavailable");
    return this.waitForService(grant, signal);
  }

  private async waitForService(grant: ProjectGrant, signal?: AbortSignal): Promise<MemoryService> {
    // Callers can share an opening attempt but not cancellation or deadlines.
    // An old project may need new indexes. Only back off before any DDL runs.
    const deadline = performance.now() + writerWaitMs;
    let pause = 8;
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await this.serviceOnce(grant);
      } catch (error) {
        const remaining = deadline - performance.now();
        if (!(error instanceof SchemaLockBusy) || remaining <= 0) throw error;
        await delay(Math.min(remaining, pause + Math.random() * pause), undefined, { signal });
        if (performance.now() >= deadline) throw error;
        if (!this.isCurrent(grant)) throw Object.assign(new Error("Project service unavailable"), { statusCode: 403 });
        pause = Math.min(128, pause * 2);
      }
    }
  }

  private serviceOnce(grant: ProjectGrant): Promise<MemoryService> {
    const scope = `${grant.tenant}/${grant.project}`;
    let pending = this.stores.get(scope);
    if (!pending) {
      pending = this.open(grant).catch((error: unknown) => {
        this.stores.delete(scope);
        throw error;
      });
      this.stores.set(scope, pending);
    }
    return pending;
  }

  private async open({ tenant, project }: ProjectGrant): Promise<MemoryService> {
    checkedDirectory(this.root, true);
    const tenantDirectory = join(this.root, `tenant-${tenant}`);
    checkedDirectory(tenantDirectory);
    const projectDirectory = join(tenantDirectory, `project-${project}`);
    checkedDirectory(projectDirectory);
    const dbPath = join(projectDirectory, "memory.db");
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const entry = lstatSync(dbPath + suffix, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error("Invalid project database file");
    }
    const encryption = resolveEncryption(dbPath, { env: this.env, requested: this.env.CORTEXDB_ENCRYPT === "1" || undefined });
    const service = new MemoryService({
      dbPath,
      nonBlockingOpen: true,
      embeddingStorage: embeddingStorage(this.env),
      fileKey: databaseFileKey(this.env),
      persistGraph: this.env.CORTEXDB_GRAPH_CACHE === "1",
      lowMemory: lowMemoryFromEnv(this.env),
      encryptionKey: encryption.key,
      ...(encryption.seal ? ENCRYPTION_IMPLIED_OPTIONS : {}),
      config: { seedMode: seedModeFromEnv(this.env) },
    });
    try {
      if (this.model) await service.useEmbedder(await this.model());
      return service;
    } catch (error) {
      service.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    const stores = [...this.stores.values()];
    this.stores.clear();
    await Promise.allSettled(stores.map(async (pending) => (await pending).close()));
  }
}

export function loadTenancy(env: Record<string, string | undefined> = process.env): TenantAccess | undefined {
  const file = env.CORTEXDB_TENANCY_FILE;
  if (file === undefined) return undefined;
  if (!file.trim()) throw new Error("CORTEXDB_TENANCY_FILE must name a configuration file");
  if (env.CORTEXDB_PATH !== undefined || env.CORTEXDB_NAMESPACE !== undefined || env.CORTEXDB_HTTP_TOKEN !== undefined ||
      env.CORTEXDB_READ_ONLY === "1") {
    throw new Error("Tenancy requires project credentials and a project root; remove legacy database, token and read-only settings");
  }
  if (env.CORTEXDB_ENCRYPTION_KEY !== undefined && !/^[a-fA-F0-9]{64}$/.test(env.CORTEXDB_ENCRYPTION_KEY)) {
    throw new Error("CORTEXDB_ENCRYPTION_KEY must contain 64 hexadecimal characters");
  }
  if (env.CORTEXDB_ENCRYPT === "1" && env.CORTEXDB_ENCRYPTION_KEY === undefined && env.CORTEXDB_KEY_FILE === undefined) {
    throw new Error("Encrypted tenancy requires a pre-provisioned CORTEXDB_ENCRYPTION_KEY or CORTEXDB_KEY_FILE");
  }
  if (env.CORTEXDB_KEY_FILE !== undefined && !lstatSync(resolve(env.CORTEXDB_KEY_FILE), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("CORTEXDB_KEY_FILE must be an existing regular key file in tenancy mode");
  }
  return new TenantAccess(file, env);
}
