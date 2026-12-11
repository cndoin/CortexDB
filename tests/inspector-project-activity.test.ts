import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectActivity } from "../app/lib/project-activity.js";

test("Inspector shows only the selected database's complete project audit events", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cortexdb-activity-"));
  const databaseDir = join(directory, "tenant-local", "project-notes");
  mkdirSync(databaseDir, { recursive: true });
  const database = join(databaseDir, "memory.db");
  const standalone = join(directory, "standalone.db");
  const config = join(directory, "tenancy.json");
  writeFileSync(database, "");
  writeFileSync(standalone, "");
  writeFileSync(config, JSON.stringify({
    root: ".",
    auditLog: "audit.jsonl",
    projects: [{ tenant: "local", project: "notes" }, { tenant: "local", project: "other" }],
  }));
  const previous = process.env.CORTEXDB_TENANCY_FILE;
  process.env.CORTEXDB_TENANCY_FILE = config;
  t.after(() => {
    if (previous === undefined) delete process.env.CORTEXDB_TENANCY_FILE;
    else process.env.CORTEXDB_TENANCY_FILE = previous;
    rmSync(directory, { recursive: true, force: true });
  });
  assert.deepEqual(projectActivity(database), { status: "ready", events: [] });
  const event = {
    tenant: "local", project: "notes", at: "2026-12-11T08:00:00.000Z",
    actor: "a".repeat(64), transport: "mcp", role: "writer", operation: "memory_write", stage: "returned",
  };
  writeFileSync(join(directory, "audit.jsonl"), [
    JSON.stringify({ ...event, project: "other" }),
    "invalid JSON",
    JSON.stringify(event),
    JSON.stringify({ ...event, stage: "started" }),
  ].join("\n"));
  assert.deepEqual(projectActivity(database), {
    status: "ready",
    events: [{ at: event.at, actor: "a".repeat(12), transport: "mcp", role: "writer", operation: "memory_write", stage: "returned" }],
  });
  assert.deepEqual(projectActivity(standalone), { status: "unconfigured" });
});
