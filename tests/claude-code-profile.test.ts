import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const cli = fileURLToPath(new URL("../src/cli-entry.ts", import.meta.url));

function fixture(run: (ctx: {
  root: string; home: string; work: string; db: string;
  cli(args: string[], override: string): SpawnSyncReturns<string>;
}) => void) {
  const root = mkdtempSync(join(tmpdir(), "cortex-claude-profile-"));
  const home = join(root, "home");
  const work = join(root, "workspace");
  const db = join(root, "memory.db");
  mkdirSync(home);
  mkdirSync(work);
  try {
    run({
      root, home, work, db,
      cli(args, override) {
        return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, ...args], {
          cwd: work, encoding: "utf8", timeout: 20_000,
          env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData"), XDG_CONFIG_HOME: join(home, ".config"),
            CLAUDE_CONFIG_DIR: override, CODEX_HOME: "", NO_COLOR: "1" }
        });
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Claude Code uses its explicit profile, preserving default profile, unrelated config and exact backups", () => fixture(f => {
  const profile = join(f.root, "profile with spaces");
  mkdirSync(profile);
  const defaultFile = join(f.home, ".claude.json");
  const configFile = join(profile, ".claude.json");
  const original = '{"projects":{"keep":{"hasTrustDialogAccepted":false}},"mcpServers":{"keep":{"type":"stdio","command":"other","args":[]}},"theme":"dark"}\n';
  const defaultOriginal = '{"mcpServers":{"untouched":{"command":"default"}}}\n';
  writeFileSync(defaultFile, defaultOriginal);
  writeFileSync(configFile, original);
  const args = ["--target", "claude-code", "--db", f.db, "--core-tools"];
  // Before installation, the selected profile is not ready.
  const before = f.cli(["doctor", ...args, "--json"], profile);
  assert.equal(before.status, 1, before.stderr);
  assert.equal(JSON.parse(before.stdout).checks.find((x: { id: string }) => x.id === "agent:claude-code").reason, "registration_missing_or_different");
  assert.equal(f.cli(["install", ...args, "--dry-run"], profile).status, 0);
  assert.equal(readFileSync(configFile, "utf8"), original);
  assert.deepEqual(readdirSync(profile), [".claude.json"]);
  const install = f.cli(["install", ...args], profile);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  const content = readFileSync(configFile, "utf8");
  const parsed = JSON.parse(content);
  assert.deepEqual(parsed.projects, JSON.parse(original).projects);
  assert.equal(parsed.theme, "dark");
  assert.deepEqual(parsed.mcpServers.keep, JSON.parse(original).mcpServers.keep);
  assert.equal(parsed.mcpServers.cortexdb.env.CORTEXDB_PATH, f.db);
  assert.equal(parsed.mcpServers.cortexdb.env.CORTEXDB_TOOL_PROFILE, "core");
  const backup = readdirSync(profile).find(x => x.endsWith(".bak"));
  assert.ok(backup);
  assert.equal(readFileSync(join(profile, backup), "utf8"), original);
  assert.equal(readFileSync(defaultFile, "utf8"), defaultOriginal);
  assert.equal(f.cli(["install", ...args], profile).status, 0);
  assert.equal(readFileSync(configFile, "utf8"), content);
  assert.equal(readdirSync(profile).filter(x => x.endsWith(".bak")).length, 1);
  const doctor = f.cli(["doctor", ...args, "--json"], profile);
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.deepEqual(JSON.parse(doctor.stdout).checks.find((x: {id: string}) => x.id === "agent:claude-code"),
    {id: "agent:claude-code", status: "ready", reason: "registration_matches"});
}));

test("Claude Code relative profile overrides cwd and requires explicit --create --force for a missing directory", () => fixture(f => {
  const override = "disposable profile";
  const profile = join(f.work, override);
  const defaultFile = join(f.home, ".claude.json");
  const original = '{"mcpServers":{"keep":{"command":"default"}}}';
  writeFileSync(defaultFile, original);
  const args = ["--target", "claude-code", "--db", f.db];
  const preview = f.cli(["install", ...args, "--create", "--force", "--dry-run"], override);
  assert.equal(preview.status, 0, preview.stderr + preview.stdout);
  assert.equal(existsSync(profile), false);
  assert.equal(f.cli(["install", ...args, "--create"], override).status, 1);
  assert.equal(existsSync(profile), false);
  const install = f.cli(["install", ...args, "--create", "--force"], override);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.equal(JSON.parse(readFileSync(join(profile, ".claude.json"), "utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH, f.db);
  assert.equal(readFileSync(defaultFile, "utf8"), original);
}));

test("Claude Code invalid explicit profile fails without falling back to the default", () => fixture(f => {
  const invalid = join(f.root, "not-directory");
  const original = '{"mcpServers":{"keep":{"command":"default"}}}';
  const defaultFile = join(f.home, ".claude.json");
  writeFileSync(defaultFile, original);
  writeFileSync(invalid, "sentinel");
  const args = ["--target", "claude-code", "--db", f.db];
  for (const more of [[], ["--create"], ["--create", "--dry-run"]]) {
    const result = f.cli(["install", ...args, ...more], invalid);
    assert.equal(result.status, 1);
    assert.match(result.stderr + result.stdout, /Invalid CLAUDE_CONFIG_DIR/);
  }
  const doctor = f.cli(["doctor", ...args, "--json"], invalid);
  assert.equal(doctor.status, 1);
  assert.equal(JSON.parse(doctor.stdout).checks.find((x: {id: string}) => x.id === "agent:claude-code").reason, "config_resolution_failed");
  assert.equal(readFileSync(defaultFile, "utf8"), original);
  assert.equal(readFileSync(invalid, "utf8"), "sentinel");
}));

test("Claude Code project-only and empty profile retain their distinct scopes", () => fixture(f => {
  const profile = join(f.root, "custom-profile");
  mkdirSync(profile);
  const global = join(profile, ".claude.json");
  const defaultFile = join(f.home, ".claude.json");
  const original = '{"mcpServers":{"keep":{"command":"other"}}}';
  writeFileSync(global, original);
  writeFileSync(defaultFile, original);
  const args = ["--target", "claude-code", "--db", f.db, "--core-tools"];
  const install = f.cli(["install", ...args, "--project-only", "--create"], profile);
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.equal(readFileSync(global, "utf8"), original);
  assert.equal(readFileSync(defaultFile, "utf8"), original);
  assert.equal(JSON.parse(readFileSync(join(f.work, ".mcp.json"), "utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH, f.db);
  const doctor = f.cli(["doctor", ...args, "--project-only", "--json"], profile);
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.equal(JSON.parse(doctor.stdout).scope, "project");
  const fallback = f.cli(["install", ...args], "");
  assert.equal(fallback.status, 0, fallback.stderr + fallback.stdout);
  assert.equal(JSON.parse(readFileSync(defaultFile, "utf8")).mcpServers.cortexdb.env.CORTEXDB_PATH, f.db);
  assert.equal(readFileSync(global, "utf8"), original);
}));
