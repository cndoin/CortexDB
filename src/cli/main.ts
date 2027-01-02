#!/usr/bin/env node
/**
 * `cortexdb` — one-command installer and launcher.
 *
 * DESIGN CONSTRAINT: ZERO RUNTIME DEPENDENCIES FOR THE INSTALL PATH.
 *
 * `install` and `init-rules` must work on a machine where `npm install` has not finished, or
 * where the user is deliberately running the CLI alone. That means they use only `node:`
 * builtins. `mcp` is the exception -- it needs the SDK and the storage layer -- so it is
 * imported lazily, and its failure message says exactly what is missing rather than throwing
 * a module-resolution stack at the user.
 *
 * The second constraint is that every command is honest about failure. An installer that
 * prints "done" after skipping four of six agents because the directories did not exist is
 * worse than one that fails loudly: the user believes they are set up.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

import {
  agentDefinitions,
  assertDistinctAgentConfig,
  expandPath,
  ensureParentDirectory,
  normaliseAgentId,
  projectMcpJsonPath,
  projectAgentDefinition,
  resolveAgent,
  resolveAllAgents,
  type AgentId,
  type ResolvedAgent,
} from "./agents.js";
import {
  writeAgentConfig,
  injectJsonServer,
  injectTomlServer,
  tomlServerDisabled,
  type ServerEntry,
  type WriteResult,
} from "./config-writer.js";
import {
  RULE_FILES,
  applyRulesBlock,
  hasRulesBlock,
  renderRulesBlock,
  type RulesResult,
} from "./rules.js";

import { EXTRA_JSON_TARGETS, extendedProfiles, exportTarget } from "./group-access.js";
import { databasePath, globalDatabasePath } from "../storage/location.js";
import { createInstallAudit } from "./install-audit.js";
import { agentMemoryPath, explicitMemoryScope } from "./memory-scope.js";
import { isValidAgentGroupName } from "./memory-group-name.js";
import { assertAgentGroupLocation } from "../storage/agent-group-location.js";

const SERVER_NAME = "cortexdb";
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ---------------------------------------------------------------------------- output

const useColour = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

const paint = (code: string) => (text: string) => (useColour ? `\u001b[${code}m${text}\u001b[0m` : text);
const dim = paint("2");
const bold = paint("1");
const green = paint("32");
const yellow = paint("33");
const red = paint("31");
const cyan = paint("36");

function line(text = ""): void {
  process.stdout.write(`${text}\n`);
}

/** Diagnostics go to stderr so that stdout stays scriptable. */
function warn(text: string): void {
  process.stderr.write(`${yellow("warning:")} ${text}\n`);
}

function fail(text: string): never {
  process.stderr.write(`${red("error:")} ${text}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------- arguments

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];

    if (token.startsWith("--")) {
      const withoutPrefix = token.slice(2);
      const equals = withoutPrefix.indexOf("=");

      if (equals !== -1) {
        flags.set(withoutPrefix.slice(0, equals), withoutPrefix.slice(equals + 1));
        continue;
      }

      // A flag followed by a value that is not itself a flag takes that value.
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        flags.set(withoutPrefix, next);
        i++;
      } else {
        flags.set(withoutPrefix, true);
      }
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      flags.set(token.slice(1), true);
      continue;
    }

    positionals.push(token);
  }

  const command = positionals[0] ?? (flags.has("version") || flags.has("v") ? "version" : "help");
  return { command, positionals: positionals.slice(1), flags };
}

function flagString(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

// ---------------------------------------------------------------------------- paths

/**
 * Where the compiled MCP server lives.
 *
 * Preference order matters. A globally installed package has `dist/mcp/server.js` next to
 * `dist/cli.js`; a checkout being developed against may only have sources. Pointing the agent
 * at a path that does not exist produces a config that looks correct and fails at runtime, so
 * the resolver verifies existence and falls back rather than assuming.
 */
export function resolveMcpServerPath(packageRoot = PACKAGE_ROOT): {
  path: string;
  runner: "node" | "tsx";
  note?: string;
} {
  const compiled = join(packageRoot, "dist", "mcp", "server.js");

  if (existsSync(compiled)) {
    return { path: compiled, runner: "node" };
  }

  // Development fallback: run the TypeScript entry through tsx.
  const source = join(packageRoot, "src", "mcp", "server.ts");
  if (existsSync(source)) {
    return {
      path: source,
      runner: "tsx",
      note: "dist/mcp/server.js not found; using tsx against src/ — run `npm run build:cli` for the fast path",
    };
  }

  return {
    path: compiled,
    runner: "node",
    note: "neither dist/mcp/server.js nor src/mcp/server.ts exists; the config will not start",
  };
}

/**
 * True when this package is running out of npm's npx cache rather than an installed location.
 *
 * The cache is disposable — `npm cache clean` names it explicitly in its own help text — so a
 * config written with a path inside one of those directories stops working the day it is cleared.
 * Structural check rather than a hardcoded path: the cache always contains an `_npx` segment.
 */
export function isRunningFromNpxCache(packageRoot = PACKAGE_ROOT): boolean {
  return packageRoot.split(/[\\/]+/).includes("_npx");
}

/** Default database location, kept outside any project so memories persist across repos. */
export function defaultDatabasePath(): string {
  return globalDatabasePath();
}

/** Anchor an inherited database file to the CLI's launch directory before handing
 * it to an agent/Inspector that can run with a different working directory.
 * Keep SQLite's explicit in-memory sentinel; do not change storage-level selection. */
function selectedCliDatabasePath(env: Record<string, string | undefined> = process.env): string {
  const selected = databasePath(defaultDatabasePath(), env);
  return selected === ":memory:" ? selected : resolve(selected);
}

function resolvedDbPath(flags: Map<string, string | true>): string {
  const override = flagString(flags, "db");
  if (flags.has("db") && !override?.trim()) fail("--db requires a path");
  if (override !== undefined) return resolve(override.replace(/^~(?=$|[\\/])/, homedir()));
  return selectedCliDatabasePath();
}

/**
 * Open the service every CLI command uses.
 *
 * THERE WAS NO SUCH FUNCTION, AND THAT WAS THE BUG. The call sites each wrote `new MemoryService({ dbPath })`, so the
 * encryption options added to the service reached none of them: the feature worked in tests and no user could switch it on.
 * One constructor means the next option is threaded in one place instead of several.
 *
 * What counts as an explicit request: `--encrypt`, `CORTEXDB_ENCRYPTION_KEY`, or `CORTEXDB_KEY_FILE`. A key file that merely
 * exists does NOT count on its own, so an existing installation is never sealed without being asked.
 */
async function openService(
  dbPath: string,
  flags: Map<string, string | true>,
): Promise<InstanceType<(typeof import("../storage/service.js"))["MemoryService"]>> {
  const { MemoryService } = await import("../storage/service.js");
  const { embeddingStorage } = await import("../storage/embedding-codec.js");
  const { resolveEncryption, ENCRYPTION_IMPLIED_OPTIONS } = await import("../storage/encryption-policy.js");
  const encryption = resolveEncryption(dbPath, { requested: flags.has("encrypt") || undefined });
  if (encryption.key !== undefined) {
    // stderr, so it never mixes with command output. Always when a key was CREATED: that is the only moment the user can be
    // told a file now exists that they must back up.
    process.stderr.write(`encryption: ${encryption.detail}\n`);
  }
  // `seal` is mapped onto the two options that remove the other copies, so the reassurance printed above is true: one
  // encrypted column with nothing readable beside it. See ENCRYPTION_IMPLIED_OPTIONS for why the flag implies them.
  return new MemoryService({
    dbPath,
    embeddingStorage: embeddingStorage(process.env),
    persistGraph: flags.get("graph-cache") === true || undefined,
    encryptionKey: encryption.key,
    ...(encryption.seal ? ENCRYPTION_IMPLIED_OPTIONS : {}),
  });
}

/**
 * Build the server entry an agent should run.
 *
 * `env` carries the database path so the agent does not depend on the installer's working
 * directory. Without it, a relative default resolves against whatever directory the agent
 * happens to launch from, which differs between agents and produces "my memories vanished".
 */
export function buildServerEntry(
  mcpPath: string,
  runner: "node" | "tsx",
  dbPath: string,
  coreTools = false
): ServerEntry {
  const args = runner === "node" ? [mcpPath] : [mcpPath];

  return {
    command: runner === "node" ? "node" : "npx",
    args: runner === "node" ? args : ["tsx", ...args],
    env: { CORTEXDB_PATH: dbPath, ...(coreTools ? { CORTEXDB_TOOL_PROFILE: "core" } : {}) },
  };
}

/** DSH consumes Cordis patch-list overlays, not a general mcpServers JSON map. */
function isDeepSeekHarnessTarget(input: string): boolean {
  const key = input.trim().toLowerCase();
  return key === "deepseek-harness" || key === "dsh";
}

function mcpConfigCommand(args: ParsedArgs): void {
  validateInstallerFlags(args, ["core-tools","isolated"], ["target", "db", "share-group"]);
  const raw = flagString(args.flags, "target") ?? "";
  const target = isDeepSeekHarnessTarget(raw) ? "deepseek-harness" : normaliseAgentId(raw) ?? exportTarget(raw);
  const definition = agentDefinitions().find(agent => agent.id === target);
  const exports = [...extendedProfiles,"openclaw","hermes","langchain","continue-cli","opencode-v1","deepseek-harness","zed","amp","lm-studio","vscode"];
  if (args.positionals.length || (!definition && !exports.includes(target))) {
    fail("usage: cortexdb mcp-config --target <agent|openclaw|hermes|langchain|continue-cli|opencode-v1|deepseek-harness> [--db <file>] [--core-tools]");
  }
  const server = resolveMcpServerPath();
  if (!existsSync(server.path)) fail("MCP server entry point missing; run npm run build:cli");
  const entry = buildServerEntry(server.path, server.runner, agentMemoryPath(target === "opencode-v1" ? "opencode" : target, args.flags), args.flags.get("core-tools") === true);
  if (server.runner === "node") entry.command = process.execPath;
  const servers = { [SERVER_NAME]: entry };
  if (definition) {
    if (definition.resolutionError) fail(definition.resolutionError);
    const adapted = {...entry, nativeCopilot: definition.nativeCopilot,
      nativeOpenCode: definition.nativeOpenCode, nativeCline: definition.id === "cline"};
    const config = definition.format === "toml"
      ? injectTomlServer(null, SERVER_NAME, adapted).content
      : injectJsonServer(null, SERVER_NAME, adapted).content;
    process.stdout.write(config);
    return;
  }
  if (target === "deepseek-harness") {
    // Do not emit a launcher that invokes a package manager at host startup. A
    // compiled, absolute Node entry point works even if DSH scrubs ambient PATH.
    if (server.runner !== "node") fail("DeepSeek Harness requires the compiled MCP server; run npm run build:cli");
    // JSON is a plain YAML 1.2 data subset. It avoids YAML tag evaluation and
    // preserves literal spaces, unicode and Windows backslashes in paths.
    // DSH's documented patch-list is supplied as an opt-in standalone overlay;
    // never overwrite the profile/global patch files or change approvals.
    line(JSON.stringify([{ insert: [{
      id: "memory-cortexdb",
      name: "@deepseek-ai/dsh-mcp-client",
      config: {
        serverName: SERVER_NAME,
        transport: "stdio",
        ...entry,
        cwd: dirname(server.path),
        expandTemplates: false,
      },
    }] }], null, 2));
    return;
  }
  const configs: Record<string, unknown> = {
    ...Object.fromEntries(EXTRA_JSON_TARGETS.map(id=>[id,{mcpServers:servers}])),
    zcode: { mcp: { servers } },
    openclaw: { mcp: { servers } },
    zed: { context_servers: servers },
    amp: { "amp.mcpServers": servers },
    "lm-studio": { mcpServers: servers },
    vscode: { servers: { [SERVER_NAME]: { type:"stdio", ...entry } } },
    hermes: { mcp_servers: servers },
    langchain: { [SERVER_NAME]: { transport: "stdio", ...entry } },
    "continue-cli": { mcpServers: [{ name: SERVER_NAME, type: "stdio", ...entry }] },
    "opencode-v1": { mcp: { [SERVER_NAME]: { type:"local", command:[entry.command,...entry.args], environment:entry.env } } },
  };
  line(JSON.stringify(configs[target], null, 2));
}

// ---------------------------------------------------------------------------- install

function confirmConfigLayout(agent: ResolvedAgent): void {
  if (agent.definition.resolutionError) throw new Error(agent.definition.resolutionError);
  assertDistinctAgentConfig(agent, resolveAllAgents());
  if (!agent.definition.nativeOpenCode) return;
  const other = agent.configPath.endsWith(".jsonc") ? agent.configPath.slice(0,-1) : agent.configPath + "c";
  if (existsSync(other)) throw new Error("both OpenCode JSON and JSONC files exist; review precedence and merge manually");
}

interface InstallOutcome {
  agent: ResolvedAgent;
  result: WriteResult | null;
  error?: string;
}

/** Installer flags are fail-closed: a malformed preview must never become a write. */
function validateInstallerFlags(args: ParsedArgs, booleans: string[], values: string[]): void {
  for (const name of args.flags.keys()) {
    if (!booleans.includes(name) && !values.includes(name)) fail(`unknown option --${name}`);
  }
  for (const name of booleans) {
    if (args.flags.has(name) && args.flags.get(name) !== true) {
      fail(`--${name} does not take a value`);
    }
  }
  for (const name of values) {
    if (args.flags.has(name) && !flagString(args.flags, name)?.trim()) {
      fail(`--${name} requires a value`);
    }
  }
}

function installCommand(args: ParsedArgs): void {
  validateInstallerFlags(args, ["dry-run", "create", "force", "project", "project-only", "core-tools", "isolated"], ["target", "db", "audit-log", "config", "share-group"]);
  if (args.positionals.length > 1 || (args.flags.has("target") && args.positionals.length > 0)) {
    fail("provide exactly one install target, either positionally or with --target");
  }
  const targetSpec = flagString(args.flags, "target") ?? args.positionals[0] ?? "all";
  const projectOnly = args.flags.get("project-only") === true;
  const customConfig = flagString(args.flags,"config");
  if (projectOnly && args.flags.has("project")) fail("--project-only and --project are mutually exclusive");
  if (customConfig && (projectOnly || args.flags.has("project"))) fail("--config cannot be combined with project options");
  const create = args.flags.get("create") === true || projectOnly;
  const force = args.flags.get("force") === true;
  const dryRun = args.flags.get("dry-run") === true;
  const auditPath = flagString(args.flags, "audit-log");
  if (args.flags.has("audit-log") && !auditPath?.trim()) fail("--audit-log requires a JSON Lines file path");
  if (isDeepSeekHarnessTarget(targetSpec)) {
    fail("DeepSeek Harness is export-only; run cortexdb mcp-config --target deepseek-harness --core-tools and use the DSH --patch overlay or Settings");
  }
  const normalised = normaliseAgentId(targetSpec);
  if (normalised === null) {
    fail(
      `unknown target "${targetSpec}". ` +
        `Expected one of: all, ${agentDefinitions().map((a) => a.id).join(", ")}`
    );
  }

  const server = resolveMcpServerPath();
  if (!existsSync(server.path)) fail("MCP server entry point missing; run npm run build:cli");
  const all = resolveAllAgents();
  let selected = normalised === "all"
    ? all.filter((agent) => !agent.definition.projectScoped)
    : all.filter((agent) => agent.definition.id === normalised);
  if (customConfig) {
    if (normalised === "all") fail("--config requires an explicit agent target");
    selected = [resolveAgent({...selected[0].definition,candidates:[expandPath(customConfig)]})];
  }
  if (projectOnly) {
    if (normalised === "all") fail("--project-only requires an explicit agent target");
    const definition = projectAgentDefinition(selected[0].definition);
    if (!definition) fail("this agent has no verified project-only config path; use mcp-config");
    selected = [resolveAgent(definition)];
  }

  // The generic .mcp.json can be read by more than one client. It must never
  // point at an automatically chosen private Agent database.
  const genericProject = args.flags.get("project") === true ||
    selected.some(agent => basename(agent.configPath).toLowerCase() === ".mcp.json");
  if (genericProject && !explicitMemoryScope(args.flags)) {
    fail("Generic .mcp.json may be read by multiple agents; explicitly choose --share-group <name> or --db <file>.");
  }
  const paths = new Map(selected.map(agent => [agent.definition.id, agentMemoryPath(agent.definition.id, args.flags)]));
  const projectDbPath = genericProject ? agentMemoryPath("project", args.flags) : undefined;
  const pathFor = (agent: ResolvedAgent) => paths.get(agent.definition.id)!;
  const entryFor = (dbPath: string) => {
    const entry = buildServerEntry(server.path, server.runner, dbPath, args.flags.get("core-tools") === true);
    if (server.runner === "node") entry.command = process.execPath;
    return entry;
  };

  // Constructing the audit writer only validates its path; it does not create the log.
  const audit = auditPath ? createInstallAudit(auditPath, () => {
    warn("Could not finish a configuration audit event. Inspect the configuration and audit log before retrying.");
    process.exitCode = 1;
  }, [...selected.map(agent => agent.configPath), ...(args.flags.get("project") === true ? [projectMcpJsonPath()] : []), ...paths.values(), ...(projectDbPath ? [projectDbPath] : [])]) : undefined;
  const audited = (target: string, path: string, write: () => WriteResult) => !dryRun && audit ? audit(target, path, write) : write();

  line();
  line(bold("cortexdb install"));
  line(dim(`  server: ${server.path}`));
  line(dim(`  runner: ${server.runner}`));
  line(dim(`  memory: ${explicitMemoryScope(args.flags) ? "explicit database selection (may share)" : "isolated per Agent (default)"}`));
  for (const agent of selected) line(dim(`  ${agent.definition.id}: ${pathFor(agent)}`));
  if (projectDbPath) line(dim(`  project: ${projectDbPath} (shared config)`));
  line(dim("  Existing database files are not moved, merged or deleted. Restart clients after reconfiguration."));
  if (server.note) line(dim(`  note:   ${server.note}`));
  if (dryRun) line(yellow("  dry run: nothing will be written"));
  line();

  const outcomes: InstallOutcome[] = [];

  for (const agent of selected) {
    try {
      confirmConfigLayout(agent);
      // `--create` means "write the config even though I have not launched the agent yet".
      //
      // It does NOT mean "create a whole installation tree for an agent the user does not
      // have". Measured: with --create, Cline and Claude Desktop were written into the real
      // %APPDATA% on a machine that has neither, and the user would later find a config for
      // an application that has never been installed -- plus a `.bak` directory tree they
      // did not ask for.
      //
      // The line is drawn at the agent's OWN root, one level up from its config file. If
      // that root does not exist, the agent is not installed and we skip it regardless of
      // --create. `--force` overrides, for the case where someone genuinely wants the file
      // pre-placed before installing the agent.
      if (!agent.existed && create) {
        const agentRoot = dirname(agent.configPath);
        const rootExists = existsSync(agentRoot);

        if (!rootExists && force !== true && !agent.definition.projectScoped) {
          outcomes.push({
            agent,
            result: {
              path: agent.configPath,
              changed: false,
              backup: null,
              action: "skipped",
              notes: [
                `${agentRoot} does not exist, so ${agent.definition.label} is probably not installed. ` +
                  `Use --target ${agent.definition.id} --create --force to create this directory`,
              ],
            },
          });
          continue;
        }

        if (!dryRun) ensureParentDirectory(agent.configPath);
      }

      const result = audited(agent.definition.id, agent.configPath, () => writeAgentConfig(
        agent.configPath, agent.definition.format, SERVER_NAME,
        {
          ...entryFor(pathFor(agent)),
          nativeCopilot: agent.definition.nativeCopilot,
          nativeOpenCode: agent.definition.nativeOpenCode,
          nativeCline: agent.definition.id === "cline" && agent.matchedIndex <= 0,
        }, { create, preview: dryRun },
      ));

      outcomes.push({ agent, result });
    } catch (error) {
      outcomes.push({
        agent,
        result: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  printInstallTable(outcomes, { create, dryRun, selected: normalised });

  let projectConfigured = false;
  // Also write the project-level .mcp.json when asked. Several agents read it and it is the
  // only option that can be committed alongside the code.
  if (!projectOnly && args.flags.get("project") === true) {
    const projectPath = projectMcpJsonPath();
    try {
      const projectEntry = { ...entryFor(projectDbPath!), nativeCopilot: normalised === "copilot" };
      const result = audited("project", projectPath, () => writeAgentConfig(projectPath, "json", SERVER_NAME, projectEntry, { create: true, preview: dryRun }));
      projectConfigured = result.action !== "skipped";
      const status = dryRun ? previewAction(result.action) : result.action;
      line(`  ${dryRun ? dim("·") : result.changed ? green("✓") : dim("·")} .mcp.json ${status} ${dim(projectPath)}`);
    } catch (error) {
      warn(`${dryRun ? "project config preview failed" : ".mcp.json not written"}: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    line();
  }

  // A blank DB is created on first MCP start, but telling the user where it will be is the
  // difference between "it works" and "where did my memories go".
  const anyRegistration = projectConfigured || outcomes.some(outcome => outcome.result !== null && outcome.result.action !== "skipped");
  if (!dryRun && anyRegistration && [...paths.values(), ...(projectDbPath ? [projectDbPath] : [])].some(path => !existsSync(path))) {
    line(dim("  Missing database files will be created on first use."));
    line();
  }

  const skipped = outcomes.filter(
    (outcome) => outcome.result !== null && outcome.result.action === "skipped"
  ).length;
  const errored = outcomes.filter((outcome) => outcome.error !== undefined).length;

  if (errored > 0) {
    line(red(`${errored} agent(s) failed. Nothing was written for those.`));
    process.exitCode = 1;
  }

  if (dryRun) return;

  if (!anyRegistration && skipped > 0) {
    process.exitCode = 1;
    line(yellow("No agent was configured."));
    if (!create) line(dim("  Use --target <agent> --create to add a missing config in an existing directory."));
    else line(dim("  Open the selected agent once to initialise its settings directory, then retry."));
    line();
  }

  if (anyRegistration) {
    line(dim("Next: `cortexdb init-rules` writes the protocol into AGENTS.md / CLAUDE.md."));
    line(dim("Restart the agent so it picks up the new MCP server."));
    line();
  }

  // The config just written points wherever this package lives. Under npx that is a cache
  // directory, and npm documents that clearing the cache removes it — which would leave every
  // agent configured above pointing at a missing file, with no error that leads back here.
  if (anyRegistration && isRunningFromNpxCache()) {
    line(yellow("Heads up: this package is running from npm's npx cache."));
    line(dim("  The agent config points into that cache, which is temporary — `npm cache clean`"));
    line(dim("  removes it, and the server will then fail to start with a bare ENOENT."));
    line(dim("  For a durable path: npm install -g \"git+https://github.com/cndoin/CortexDB.git#next/cortexdb-v2\" && cortexdb install"));
    line();
  }
}

function previewAction(action: WriteResult["action"]): string {
  return action === "created" ? "would create" : action === "updated" ? "would update" :
    action === "unchanged" ? "would leave unchanged" : "would skip";
}

function printInstallTable(
  outcomes: InstallOutcome[],
  context: { create: boolean; dryRun: boolean; selected: AgentId | "all" }
): void {
  const rows: { agent: string; status: string; path: string; note: string }[] = [];

  for (const { agent, result, error } of outcomes) {
    const label = agent.definition.label;

    if (error !== undefined) {
      rows.push({ agent: label, status: red("error"), path: agent.configPath, note: error });
      continue;
    }

    if (result === null) continue;
    if (context.dryRun) {
      rows.push({ agent: label, status: dim(previewAction(result.action)), path: result.path, note: result.notes[0] ?? "" });
      continue;
    }

    switch (result.action) {
      case "created":
        rows.push({
          agent: label,
          status: green("created"),
          path: result.path,
          note: result.backup ? `backup ${result.backup}` : "",
        });
        break;
      case "updated":
        rows.push({
          agent: label,
          status: green("updated"),
          path: result.path,
          note: result.backup ? `backup ${result.backup}` : "",
        });
        break;
      case "unchanged":
        rows.push({ agent: label, status: dim("unchanged"), path: result.path, note: "" });
        break;
      case "skipped":
        rows.push({
          agent: label,
          status: yellow("skipped"),
          path: result.path,
          note: result.notes[0] ?? agent.definition.hint ?? "file not found",
        });
        break;
    }
  }

  const agentWidth = Math.max(4, ...rows.map((row) => row.agent.length));
  const statusWidth = Math.max(6, ...rows.map((row) => stripAnsi(row.status).length));

  for (const row of rows) {
    const padding = " ".repeat(Math.max(0, statusWidth - stripAnsi(row.status).length));
    line(`  ${row.agent.padEnd(agentWidth)}  ${row.status}${padding}  ${dim(row.path)}`);
    if (row.note.length > 0) {
      line(`  ${" ".repeat(agentWidth)}  ${" ".repeat(statusWidth)}  ${dim(`└ ${row.note}`)}`);
    }
  }

  line();
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

// ---------------------------------------------------------------------------- init-rules

function initRulesCommand(args: ParsedArgs): void {
  validateInstallerFlags(args, ["dry-run"], ["file"]);
  if (args.positionals.length > 0) fail("unexpected positional arguments for init-rules");
  const dryRun = args.flags.get("dry-run") === true;
  const only = flagString(args.flags, "file");
  const cwd = process.cwd();

  const block = renderRulesBlock({ serverName: SERVER_NAME });

  line();
  line(bold("cortexdb init-rules"));
  line(dim(`  in ${cwd}`));
  line();

  const targets = only !== undefined ? RULE_FILES.filter((file) => file.path === only) : RULE_FILES;

  if (targets.length === 0) {
    fail(`no such rules file "${only}". Expected one of: ${RULE_FILES.map((f) => f.path).join(", ")}`);
  }

  const results: { label: string; result: RulesResult }[] = [];

  for (const file of targets) {
    const path = join(cwd, file.path);

    if (dryRun) {
      const state = hasRulesBlock(path) ? "would replace" : existsSync(path) ? "would append" : "would create";
      line(`  ${file.path.padEnd(14)}  ${dim(state)}`);
      continue;
    }

    try {
      const result = applyRulesBlock(path, block);
      results.push({ label: file.path, result });
    } catch (error) {
      warn(`${file.path} not written: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }

  if (dryRun) {
    line();
    line(yellow("  dry run: nothing was written"));
    line();
    return;
  }

  const width = Math.max(...results.map((entry) => entry.label.length), 10);

  for (const { label, result } of results) {
    const status =
      result.action === "created"
        ? green("created")
        : result.action === "appended"
          ? green("appended")
          : result.action === "replaced"
            ? green("replaced")
            : dim("unchanged");

    const delta =
      result.action === "unchanged"
        ? ""
        : dim(`  ${result.before} → ${result.after} bytes`);

    line(`  ${label.padEnd(width)}  ${status}${delta}`);
  }

  line();
  line(
    dim(
      "The block is fenced by markers, so re-running replaces it instead of appending a copy."
    )
  );
  line();
}

// ---------------------------------------------------------------------------- doctor

/**
 * Report what would actually happen, without changing anything.
 *
 * This exists because the most common support question after an install is "it is not
 * working", and the answer is almost always one of four things: the agent has no config
 * file, the server path is wrong, the database directory is not writable, or the agent was
 * never restarted. Printing all four takes a second and saves a round trip.
 */
type DoctorStatus = "ready" | "not_ready" | "first_use";
interface DoctorCheck {
  id: string;
  name: string;
  ok: boolean; // Preserve the existing human check presentation.
  status: DoctorStatus;
  reason: string;
  detail: string;
  toolCount?: number;
}

/** Inspect the ordinary writable DB path without creating files or opening a database. */
function databaseDirectoryCheck(dbPath: string): { ok: boolean; blocked: boolean; detail: string; status: DoctorStatus; reason: string } {
  const directory = dirname(dbPath);
  try {
    const file = statSync(dbPath, { throwIfNoEntry: false });
    if (file && !file.isFile()) {
      return { ok: false, blocked: true, detail: `${dbPath} (not a regular file)`, status: "not_ready", reason: "database_not_regular" };
    }
    if (file) {
      try {
        // Parent permission is not enough for an existing database. The
        // default Agent registration intends to open it for reading/writing.
        accessSync(dbPath, constants.R_OK | constants.W_OK);
      } catch {
        return { ok: false, blocked: true, detail: `${dbPath} (existing database is not readable/writable)`, status: "not_ready", reason: "database_file_inaccessible" };
      }
    }
    let ancestor = directory;
    while (true) {
      const found = statSync(ancestor, { throwIfNoEntry: false });
      if (found) {
        if (!found.isDirectory()) return { ok: false, blocked: true, detail: `${ancestor} (not a directory)`, status: "not_ready", reason: "database_parent_not_directory" };
        accessSync(ancestor, constants.W_OK | constants.X_OK);
        return ancestor === directory
          ? { ok: true, blocked: false, detail: directory, status: file ? "ready" : "first_use", reason: file ? "database_path_accessible" : "database_not_created" }
          : { ok: false, blocked: false, detail: `${directory} (created on first use; existing parent is accessible)`, status: "first_use", reason: "database_parent_not_created" };
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) return { ok: false, blocked: true, detail: `${directory} (no accessible parent directory)`, status: "not_ready", reason: "database_parent_unavailable" };
      ancestor = parent;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const detail = code === "ENOTDIR" ? "parent is not a directory" : "could not access directory";
    return { ok: false, blocked: true, detail: `${directory} (${detail}${code ? `: ${code}` : ""})`, status: "not_ready", reason: code === "ENOTDIR" ? "database_parent_not_directory" : "database_path_unavailable" };
  }
}

async function doctorCommand(args: ParsedArgs): Promise<void> {
  validateInstallerFlags(args, ["core-tools","project-only","probe","json","isolated"], ["target","db","config","share-group"]);
  if (args.positionals.length) fail("doctor accepts --target, not positional arguments");
  const raw = flagString(args.flags,"target") ?? "all";
  if (isDeepSeekHarnessTarget(raw)) {
    fail("DeepSeek Harness is export-only; verify the overlay with dsh web --patch <file> --dump-config and check native MCP tool discovery (no automatic profile inspection)");
  }
  const selectedTarget = normaliseAgentId(raw);
  if (!selectedTarget) fail("unknown doctor target");
  const projectOnly = args.flags.get("project-only") === true;
  const customConfig = flagString(args.flags,"config");
  const probe = args.flags.get("probe") === true;
  const json = args.flags.get("json") === true;
  if (probe && selectedTarget === "all") fail("--probe requires a named --target");
  if ((projectOnly || customConfig) && selectedTarget === "all") fail("workspace or custom config requires --target");
  if (projectOnly && customConfig) fail("--config cannot be combined with --project-only");
  let inspected = resolveAllAgents().filter(agent => selectedTarget === "all" || agent.definition.id === selectedTarget);
  if (customConfig) {
    inspected = [resolveAgent({...inspected[0].definition,candidates:[expandPath(customConfig)]})];
  }
  if (projectOnly) {
    const definition = projectAgentDefinition(inspected[0].definition);
    if (!definition) fail("this agent has no verified project-only config path");
    inspected = [resolveAgent(definition)];
  }
  const server = resolveMcpServerPath();
  if (inspected.some(agent => basename(agent.configPath).toLowerCase() === ".mcp.json") && !explicitMemoryScope(args.flags)) {
    fail("Generic .mcp.json requires an explicit --share-group or --db, matching installation.");
  }
  const paths = new Map(inspected.map(agent => [agent.definition.id, agentMemoryPath(agent.definition.id,args.flags)]));
  const dbPath = selectedTarget === "all" ? undefined : paths.get(inspected[0].definition.id)!;
  const entryFor = (path: string) => {
    const entry = buildServerEntry(server.path, server.runner, path, args.flags.get("core-tools") === true);
    if (server.runner === "node") entry.command = process.execPath;
    return entry;
  };

  if (!json) {
    line();
    line(bold("cortexdb doctor"));
    line();
  }

  const checks: DoctorCheck[] = [];
  const serverExists = existsSync(server.path);

  checks.push({
    id: "mcp_server", name: "mcp server",
    ok: serverExists, status: serverExists ? "ready" : "not_ready",
    reason: serverExists ? (server.runner === "tsx" ? "source_fallback" : "server_present") : "server_missing",
    detail: server.path,
  });

  if (server.note) {
    checks.push({ id: "server_note", name: "server note", ok: false, status: serverExists ? "ready" : "not_ready", reason: serverExists ? "source_fallback" : "server_missing", detail: server.note });
  }

  const dbChecks = [...new Set(paths.values())].map(path => databaseDirectoryCheck(path));
  const dbCheck = dbChecks.find(check => check.blocked) ?? dbChecks.find(check => check.status === "first_use") ?? dbChecks[0];

  checks.push({ id: "database", name: "db directory", ok: dbCheck.ok, status: dbCheck.status, reason: dbCheck.reason, detail: dbCheck.detail });

  // Keep this floor aligned with package.json engines.node and the install guide.
  const supportedNode = Number(process.versions.node.split(".")[0]) >= 22;
  checks.push({
    id: "node", name: "node version",
    ok: supportedNode, status: supportedNode ? "ready" : "not_ready",
    reason: supportedNode ? "node_supported" : "node_unsupported",
    detail: supportedNode ? process.version : `${process.version} (requires Node.js 22 or later)`,
  });

  if (!serverExists || dbCheck.blocked || !supportedNode) process.exitCode = 1;

  let probeAllowed = false;
  for (const agent of inspected) {
    let ok = false;
    let detail = `not found (${agent.configPath})`;
    let reason = "config_missing";
    if (agent.definition.resolutionError) {
      detail = agent.definition.resolutionError;
      reason = "config_resolution_failed";
    }
    else if (agent.existed) {
      try {
        confirmConfigLayout(agent);
        const adapted = {
          ...entryFor(paths.get(agent.definition.id)!), nativeCopilot: agent.definition.nativeCopilot, nativeOpenCode: agent.definition.nativeOpenCode,
          nativeCline: agent.definition.id === "cline" && agent.matchedIndex <= 0,
        };
        const result = writeAgentConfig(agent.configPath, agent.definition.format, SERVER_NAME, adapted, { preview: true });
        const content = readFileSync(agent.configPath,"utf8");
        let disabled = false;
        if (agent.definition.format === "toml") {
          disabled = tomlServerDisabled(content, SERVER_NAME);
        } else {
          const config = JSON.parse(content);
          const stored = agent.definition.nativeOpenCode ? config.mcp?.servers?.[SERVER_NAME] : config.mcpServers?.[SERVER_NAME];
          disabled = stored?.disabled === true || stored?.enabled === false;
        }
        ok = result.action === "unchanged" && !disabled;
        if (probe && ok) {
          const {probeSupportsRegistration} = await import("./doctor-probe.js");
          probeAllowed = probeSupportsRegistration(content, agent.definition.format, adapted);
        }
        reason = disabled ? "registration_disabled" : ok ? "registration_matches" : "registration_missing_or_different";
        detail = disabled ? `CortexDB entry disabled by client settings (${agent.configPath})` : ok ? `matches current CortexDB launcher (${agent.configPath})`
          : `config exists; CortexDB entry missing or different from this invocation (${agent.configPath})`;
      } catch {
        ok = false;
        reason = "config_manual_review";
        detail = `config requires manual review (${agent.configPath})`;
      }
    }
    checks.push({ id: `agent:${agent.definition.id}`, name: agent.definition.label, ok, status: ok ? "ready" : "not_ready", reason, detail });
    if (selectedTarget !== "all" && !ok) process.exitCode = 1;
  }

  if (probe) {
    const result = process.exitCode === 1
      ? {ok:false as const, reason:"probe_prerequisites_not_ready", detail:"selected registration or local runtime is not ready; no server was started"}
      : !probeAllowed
        ? {ok:false as const, reason:"probe_custom_registration", detail:"custom registration fields or layout need native client review; no server was started"}
        : await (await import("./doctor-probe.js")).probeLauncher(entryFor(dbPath!), dbPath!, server.runner);
    checks.push({id:"mcp_probe", name:"MCP probe", ok:result.ok, status:result.ok ? "ready" : "not_ready",
      reason:result.reason, ...(result.ok ? {toolCount:result.tools}:{}), detail:result.ok
      ? `read-only discovery verified (${result.tools} tools; native Agent approval not checked)`
      : result.detail});
    if (!result.ok) process.exitCode = 1;
  }

  if (json) {
    // Inventory-wide doctor deliberately exits zero when the runtime is usable
    // even if no optional Agent is installed. Keep that exit convention while
    // exposing readiness as a separate, honest machine-readable status.
    const exitCode = Number(process.exitCode ?? 0);
    const anyRegistration = checks.some(check => check.id.startsWith("agent:") && check.status === "ready");
    const status: DoctorStatus = exitCode !== 0 || !anyRegistration ? "not_ready" : dbCheck.status;
    line(JSON.stringify({
      schema_version: 1, command: "doctor", status, exit_code: exitCode,
      target: selectedTarget, scope: projectOnly ? "project" : customConfig ? "custom" : "default",
      probe_requested: probe, server_runner: server.runner, node_version: process.version,
      // Intentionally exclude paths, human details, environment and config bytes.
      checks: checks.filter(check => check.id !== "server_note").map(({id,status,reason,toolCount}) =>
        ({id,status,reason,...(toolCount === undefined ? {} : {tool_count:toolCount})})),
    }));
    return;
  }

  const width = Math.max(...checks.map((check) => check.name.length));
  for (const check of checks) {
    const mark = check.ok ? green("✓") : dim("·");
    line(`  ${mark} ${check.name.padEnd(width)}  ${dim(check.detail)}`);
  }

  line();
  line(dim("Configured agents need a restart to pick up a new MCP server."));
  line();
}

// ---------------------------------------------------------------------------- local capture

async function captureDestination(args: ParsedArgs, paths: string[], stateFile?: string) {
  const { resolveCapturePath } = await import("../ingest/documents.js");
  const queue = args.flags.has("queue");
  const topic = flagString(args.flags, "topic");
  const db = flagString(args.flags, "db");
  const endpoint = flagString(args.flags, "rest");
  const tokenFile = flagString(args.flags, "token-file");
  const remoteFlags = ["rest", "token-file", "tenant", "project"];
  if (queue && (args.flags.get("queue") !== true || Boolean(db?.trim()) === Boolean(endpoint) ||
      (db && remoteFlags.some(name => args.flags.has(name))) ||
      (endpoint && (!tokenFile || args.flags.has("db") || args.flags.has("encrypt"))) ||
      (args.flags.has("topic") && (!topic?.trim() || topic.length > 256)))) {
    fail("Use --queue with either --db <path> or --rest <origin> --token-file <path> --tenant <tenant> --project <project>");
  }
  if (!queue && remoteFlags.some(name => args.flags.has(name))) fail("Project submission requires --queue");
  const review = queue ? await import("../ingest/review-queue.js") : undefined;
  const remote = review && endpoint ? review.projectQueue(endpoint, tokenFile!, flagString(args.flags, "tenant") ?? "", flagString(args.flags, "project") ?? "") : undefined;
  const local = review && db ? resolveCapturePath(db) : undefined;
  if (local && (process.env.CORTEXDB_TENANCY_FILE !== undefined || process.env.CORTEXDB_READ_ONLY === "1")) {
    fail("Local queue writes require a writable standalone database");
  }
  if (review) {
    const output = local ?? resolveCapturePath(tokenFile!);
    review.outsideCapture(paths, output);
    if (stateFile && resolveCapturePath(stateFile) === output) fail("Use a separate --state file");
  }
  const pins = Object.fromEntries(["os", "arch", "engine", "version"]
    .filter(field => args.flags.has("task-" + field)).map(field => [field, args.flags.get("task-" + field)]));
  if (!review && (Object.keys(pins).length || args.flags.has("task-id") || args.flags.has("task-stage"))) fail("Task association requires --queue");
  const task = review && (await import("../storage/candidate-review.js")).taskReference(
    args.flags.get("task-id"), args.flags.get("task-stage"));
  if (Object.keys(pins).length) {
    if (!task) fail("Runtime constraints require --task-id and --task-stage");
    task.runtime = (await import("../storage/candidate-review.js")).runtimePins(pins);
  }
  const destination = review && JSON.stringify([local, remote?.endpoint, remote?.tenant, remote?.project, topic, ...(task ? [task] : [])]);
  return { review, remote, local, task, topic, destination };
}

async function emitCapture(args: ParsedArgs, extract: () => Promise<{
  candidates: import("../engine/learning.js").CapturedCandidate[];
  skipped: unknown[];
}>) {
  const { resolveCapturePath } = await import("../ingest/documents.js");
  const paths = args.command === "capture-git-diff" ? [] : args.positionals.map(resolveCapturePath);
  const { review, remote, local, task, topic } = await captureDestination(args, paths);
  const result = await extract();
  if (!review) {
    line(JSON.stringify(result));
    return;
  }
  const service = local ? await openService(local, args.flags) : undefined;
  try {
    const receipt = await review.queueCapture(remote ?? { service: service! }, result.candidates, topic, new AbortController().signal, task);
    line(JSON.stringify({ review: receipt, skipped: result.skipped }));
  } finally {
    service?.close();
  }
}

async function captureFileCommand(args: ParsedArgs): Promise<void> {
  if (!args.positionals.length) fail("usage: cortexdb capture-file <path...>");
  const { captureFiles } = await import("../ingest/rich.js");
  await emitCapture(args, () => captureFiles(args.positionals));
}

async function captureLocalCandidatesCommand(args: ParsedArgs): Promise<void> {
  const model = flagString(args.flags, "model")?.trim();
  const rawPort = args.flags.get("port") ?? "11434";
  const port = typeof rawPort === "string" && /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : 0;
  if (!args.positionals.length || args.positionals.length > 10 || !model || model.length > 128 || port < 1 || port > 65535) {
    fail("usage: cortexdb capture-local-model <text-path...> --model <installed-model> [--port 11434]");
  }
  const { captureLocalCandidates } = await import("../ingest/local-candidates.js");
  await emitCapture(args, async () => {
    const result = await captureLocalCandidates(args.positionals, { model, port });
    if (!result.read.length) process.exitCode = 1;
    return result;
  });
}

async function captureOcrCommand(args: ParsedArgs): Promise<void> {
  const { captureOcr, OCR_LANGUAGE } = await import("../ingest/ocr.js");
  const engine = args.flags.get("ocr-engine") ?? "native";
  if (engine !== "native" && engine !== "wasm") fail("--ocr-engine must be native or wasm");
  const language = flagString(args.flags, "lang") ?? (args.flags.has("lang") ? "" : "eng");
  if (!args.positionals.length || args.positionals.length > 20 || !OCR_LANGUAGE.test(language)) {
    fail("usage: cortexdb capture-ocr <image-or-pdf...> [--lang eng+chi_sim] [--ocr-engine native|wasm] (1–20 files)");
  }
  await emitCapture(args, async () => {
    const result = captureOcr(args.positionals, language, Date.now(), engine === "wasm");
    if (!result.read.length) process.exitCode = 1;
    return result;
  });
}

async function captureGitDiffCommand(args: ParsedArgs): Promise<void> {
  const repo = flagString(args.flags, "repo");
  if (args.positionals.length > 20 || (args.flags.has("repo") && !repo?.trim())) {
    fail("usage: cortexdb capture-git-diff [HEAD|commit ...] [--repo <path>]");
  }
  const { captureGitDiffs } = await import("../ingest/git-diff.js");
  await emitCapture(args, async () => {
    const result = captureGitDiffs(repo ? resolve(repo) : process.cwd(), args.positionals.length ? args.positionals : ["HEAD"]);
    if (!result.reports.length) process.exitCode = 1;
    return result;
  });
}

async function captureTestCommand(args: ParsedArgs): Promise<void> {
  if (args.positionals.length < 1 || args.positionals.length > 50) {
    fail("usage: cortexdb capture-tests <junit.xml...> (1–50 reports)");
  }
  const { captureTestReports } = await import("../ingest/test-reports.js");
  await emitCapture(args, async () => {
    const result = captureTestReports(args.positionals);
    if (!result.reports.length) process.exitCode = 1;
    return result;
  });
}

async function captureWatchCommand(args: ParsedArgs): Promise<void> {
  if (!args.positionals.length) {
    fail("usage: cortexdb capture-watch <path...> [--once] [--state <file>] [--interval-ms 30000] [--max-files 500]");
  }
  const boundedInteger = (name: string, fallback: number, min: number, max: number): number => {
    const option = args.flags.get(name);
    const value = option === undefined ? fallback : typeof option === "string" && /^\d+$/.test(option) ? Number(option) : NaN;
    if (!Number.isInteger(value) || value < min || value > max) fail(`--${name} must be an integer between ${min} and ${max}`);
    return value;
  };
  const intervalMs = boundedInteger("interval-ms", 30_000, 250, 3_600_000);
  const maxFiles = boundedInteger("max-files", 500, 1, 5_000);
  const { resolveCapturePath } = await import("../ingest/documents.js");
  const paths = args.positionals.map(resolveCapturePath);
  const stateFile = flagString(args.flags, "state");
  if (args.flags.has("state") && !stateFile?.trim()) fail("--state requires a checkpoint file path");
  const { review, remote, local, task, topic, destination } = await captureDestination(args, paths, stateFile);
  const { createCaptureScanner, watchCapture } = await import("../ingest/watch.js");
  const checkpoint = stateFile ? (await import("../ingest/checkpoint.js")).openCaptureCheckpoint(resolveCapturePath(stateFile), paths, destination) : undefined;
  const scan = createCaptureScanner(paths, maxFiles, checkpoint);
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  // A broken output pipe is handled by the write callback so the checkpoint stays retryable.
  const ignoreOutputError = () => undefined;
  process.stdout.on("error", ignoreOutputError);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let previousSkipped = "";
  let service: Awaited<ReturnType<typeof openService>> | undefined;
  try {
    if (local) service = await openService(local, args.flags);
    const cycle = async (initial: boolean) => {
      const result = scan();
      const report = review ? {
        read: result.read, skipped: result.skipped, removed: result.removed,
        review: await review.queueCapture(remote ?? { service: service! }, result.candidates, topic, shutdown.signal, task),
      } : result;
      const skipped = JSON.stringify(result.skipped);
      if (initial || result.read.length || result.removed.length || skipped !== previousSkipped) {
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(JSON.stringify(report) + "\n", (error) => error ? reject(error) : resolve());
        });
      }
      checkpoint?.save(scan.snapshot());
      previousSkipped = skipped;
    };
    if (args.flags.has("once")) await cycle(true);
    else await watchCapture(paths, intervalMs, shutdown.signal, cycle);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    process.stdout.removeListener("error", ignoreOutputError);
    service?.close();
    checkpoint?.close();
  }
}

async function mergeMemoriesCommand(args: ParsedArgs): Promise<void> {
  const preferred = flagString(args.flags, "keep");
  const apply = flagString(args.flags, "apply");
  if (!preferred || !args.positionals.length || args.positionals.length > 19 ||
      (args.flags.has("apply") && (!apply || !/^[a-f0-9]{64}$/.test(apply)))) {
    fail("usage: cortexdb db-merge <duplicate-id...> --keep <preferred-id> --db <file> [--apply <preview-receipt>]");
  }
  if (!flagString(args.flags, "db")?.trim() && !process.env.CORTEXDB_PATH?.trim()) {
    fail("db-merge requires an explicit --db path or CORTEXDB_PATH");
  }
  const path = resolvedDbPath(args.flags);
  if (!existsSync(path)) fail("db-merge requires an existing database");
  const { consolidateSelectedMemories } = await import("../storage/merge-memories.js");
  const service = await openService(path, args.flags);
  try {
    line(JSON.stringify(consolidateSelectedMemories(service, preferred, args.positionals, apply)));
  } finally {
    service.close();
  }
}

async function consolidateCommand(args: ParsedArgs): Promise<void> {
  if (!flagString(args.flags, "db")?.trim() && !process.env.CORTEXDB_PATH?.trim()) {
    fail("db-consolidate requires an explicit --db path or CORTEXDB_PATH");
  }
  const rawInterval = args.flags.get("interval-ms");
  const interval = rawInterval === undefined ? undefined : Number(rawInterval);
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 60_000 || interval > 86_400_000)) {
    fail("--interval-ms must be an integer between 60000 and 86400000");
  }
  if (args.flags.has("policy") && flagString(args.flags, "policy") === undefined) fail("--policy requires a retention policy");
  const archive = args.flags.get("archive");
  if (typeof archive === "string") fail("--archive is a standalone flag");
  const { parseRetentionPolicy } = await import("../storage/retention.js");
  const policy = parseRetentionPolicy(flagString(args.flags, "policy") ?? process.env.CORTEXDB_RETENTION);
  const { consolidateMemories } = await import("../storage/consolidation.js");
  const { EMBEDDING_MODEL, isLocalEmbeddingModel } = await import("../engine/embedder.js");
  const model = flagString(args.flags, "semantic-model") ?? process.env.CORTEXDB_EMBEDDING_MODEL ?? EMBEDDING_MODEL;
  if (args.flags.has("semantic-model") && !flagString(args.flags, "semantic-model")) fail("--semantic-model requires a model ID");
  if (args.flags.has("semantic") && !isLocalEmbeddingModel(model)) fail("choose a supported local embedding model for --semantic");
  const semantic = args.flags.has("semantic") && isLocalEmbeddingModel(model)
    ? { model, preview: (await import("../storage/semantic-duplicates.js")).previewSemanticDuplicates } as const
    : undefined;
  const path = resolvedDbPath(args.flags);
  if (!existsSync(path)) fail("db-consolidate requires an existing database");
  const service = await openService(path, args.flags);
  const publish = () => {
    const now = Date.now();
    const summary = consolidateMemories(service, policy, { now, archive: archive === true });
    line(JSON.stringify({ ...summary, ...(semantic && { semantic_preview: semantic.preview(service, semantic.model, now) }) }));
  };
  try {
    publish();
  } catch (error) {
    service.close();
    throw error;
  }
  if (interval === undefined) {
    service.close();
    return;
  }
  const timer = setInterval(() => {
    try {
      publish();
    } catch (error) {
      warn(error instanceof Error ? error.message : String(error));
    }
  }, interval);
  const stop = () => { clearInterval(timer); service.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

// ---------------------------------------------------------------------------- mcp

async function mcpCommand(args: ParsedArgs): Promise<void> {
  if (process.env.CORTEXDB_TENANCY_FILE === undefined) {
    process.env.CORTEXDB_PATH = resolvedDbPath(args.flags);
  } else if (args.flags.has("db") || args.flags.has("token") || args.flags.has("encrypt")) {
    fail("Tenancy uses its configuration file. Provide CORTEXDB_ENCRYPTION_KEY or CORTEXDB_KEY_FILE to enable text encryption.");
  }

  // Lazy: `install` must work before dependencies are installed, and importing the server
  // pulls in better-sqlite3 (a native module) and the MCP SDK.
  try {
    await import("../mcp/server.js");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${red("error:")} could not start the MCP server: ${message}\n` +
        `${dim("  Run `npm install` first, or `npm run build:cli` if dist/ is missing.")}\n`
    );
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------- serve

/**
 * The REST API, for consumers that are not a model.
 *
 * MCP is a protocol for a model talking to a tool; it is the wrong shape for a build script, a CI job, a dashboard
 * or `curl`. This command starts the HTTP surface on the same handlers, so a caller that cannot speak MCP is not
 * locked out of the engine.
 */
async function serveCommand(args: ParsedArgs): Promise<void> {
  const host = flagString(args.flags, "host") ?? "127.0.0.1";
  const port = Number(flagString(args.flags, "port") ?? 7333);
  const token = flagString(args.flags, "token") ?? process.env.CORTEXDB_HTTP_TOKEN;
  const database = resolvedDbPath(args.flags);

  if (!Number.isInteger(port) || port < 0 || port > 65535) fail("--port must be an integer between 0 and 65535");

  const { startRestServer, openApiDocument } = await import("../mcp/rest.js");
  const { rateLimitFromEnv } = await import("../mcp/rate-limit.js");
  const { loadLocalModel, shouldPrepareModel } = await import("../mcp/bootstrap.js");
  const { loadTenancy } = await import("../mcp/tenancy.js");

  // `--openapi` prints the document and exits, so a client generator can run without starting a server. Writing the
  // spec to stdout rather than to a file keeps the command usable in a pipeline.
  if (args.flags.has("openapi")) {
    line(JSON.stringify(openApiDocument({ version: "0.1.0" }), null, 2));
    return;
  }

  if (process.env.CORTEXDB_TENANCY_FILE !== undefined &&
      (args.flags.has("db") || args.flags.has("token") || args.flags.has("encrypt"))) {
    fail("Tenancy uses its configuration file. Provide CORTEXDB_ENCRYPTION_KEY or CORTEXDB_KEY_FILE to enable text encryption.");
  }
  const tenancy = loadTenancy();
  const service = tenancy ? undefined : await openService(database, args.flags);
  const closeStores = async () => {
    service?.close();
    await tenancy?.close();
  };

  // Parse the limiter settings BEFORE binding, so a typo is a startup error naming the variable rather than a server
  // that starts and silently ignores the configuration.
  let rateLimit;
  try {
    rateLimit = rateLimitFromEnv();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    await closeStores();
    return;
  }

  let rest;
  try {
    if (service && shouldPrepareModel(process.env, false)) await service.useEmbedder(await loadLocalModel(process.env));
    rest = await startRestServer({
      host,
      port,
      ...(token === undefined ? {} : { token }),
      ...(tenancy ? { tenancy } : { context: { service: service!, now: Date.now() } }),
      clock: Date.now,
      version: "0.1.0",
      ...(rateLimit === undefined ? {} : { rateLimit }),
    });
  } catch (error) {
    // The refusal for a non-loopback bind without a token is the important one to surface verbatim: it explains the
    // exact risk and the two ways to fix it.
    await closeStores();
    fail(error instanceof Error ? error.message : String(error));
    return;
  }

  line(`${bold("cortexdb serve")} ${dim("->")} http://${rest.host}:${rest.port}`);
  line(dim(tenancy ? "  database: isolated project stores" : `  database: ${database}`));
  line(dim(`  routes:   GET /health, POST /v1/{search,write,context,history,link,feedback,verify,manage}`));
  if (tenancy) {
    line(dim("  auth:     project-scoped bearer credentials"));
  } else if (token === undefined) {
    line(dim(`  auth:     none (loopback bind). Set CORTEXDB_HTTP_TOKEN to require a bearer token.`));
  } else {
    line(dim(`  auth:     bearer token required`));
  }
  if (rateLimit?.requestsPerWindow !== undefined && rateLimit.requestsPerWindow > 0) {
    // The key is stated because it is the surprising part: on loopback every client shares one address, so the limit is
    // keyed on the credential. An operator who assumed per-address limiting would size it wrongly.
    line(
      dim(
        `  limit:    ${rateLimit.requestsPerWindow} requests per ${rateLimit.windowMs ?? 60_000} ms, ` +
          "keyed on the bearer token so one agent cannot starve the others",
      ),
    );
  } else {
    line(dim("  limit:    none (set CORTEXDB_HTTP_RATE_LIMIT to throttle)"));
  }
  line(dim(`  ctrl-c to stop`));

  const shutdown = async () => {
    await rest.close();
    await closeStores();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}
// ---------------------------------------------------------------------------- ui

/**
 * Locate the Next.js binary.
 *
 * Resolved through `createRequire` rather than a relative path, because this file runs from
 * `dist/cli/main.js` in an installed package and from `src/cli/main.ts` under tsx in a
 * checkout. A hardcoded `node_modules/next/...` relative to the package root happens to work
 * in both today, but only because the package root is also the project root -- which stops
 * being true the moment it is installed as a dependency of something else.
 */
function resolveNextBin(packageRoot: string): string | null {
  try {
    return createRequire(join(packageRoot, "package.json")).resolve("next/dist/bin/next");
  } catch {
    return null;
  }
}

/**
 * Start the web inspector against the global memory database.
 *
 * WHY THIS EXISTS AS A COMMAND. The memories an agent writes live in `~/.cortexdb/memory.db`,
 * and the only way to look at them was to know that the inspector reads `CORTEXDB_PATH`, set
 * it by hand, and run `next start` from the checkout. Nobody discovers that. This is the
 * whole feature: point the inspector at the real database and print a URL.
 *
 * It builds on first run because a published package ships `dist/` but not `.next/`, and
 * `next start` against a missing `.next` fails with a message that does not say "run build".
 */
/**
 * Resolve the `ui` command's arguments.
 *
 * Extracted so the decisions can be tested without spawning Next.js: the port validation and
 * the precedence of `--db` over an inherited `CORTEXDB_PATH` over the global default are the
 * parts that can be wrong, and the process launch cannot be unit-tested anyway.
 */
export function resolveUiOptions(
  flags: Map<string, string | true>,
  positionals: string[],
  env: Record<string, string | undefined> = process.env
): { ok: true; port: number; dbPath: string } | { ok: false; problem: string } {
  const portFlag = flagString(flags, "port") ?? positionals[0];
  // `Number(...)` rather than `parseInt(...)`: parseInt("3000.5") returns 3000 and silently
  // accepts a value the user did not type. A port is either an integer or it is an error.
  const port = portFlag === undefined ? 3333 : Number(portFlag);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, problem: `invalid --port "${portFlag}". Expected an integer from 1 to 65535.` };
  }

  const dbFlag = flagString(flags, "db");
  if (flags.has("db") && !dbFlag?.trim()) return { ok: false, problem: "--db requires a path" };
  try {
    const raw = flagString(flags, "target");
    const target = raw === undefined ? undefined : (isDeepSeekHarnessTarget(raw) ? "deepseek-harness" : normaliseAgentId(raw) ?? (raw === "opencode-v1" ? "opencode" : [...extendedProfiles,"hermes","openclaw","langchain","continue-cli","zed","amp","lm-studio","vscode"].includes(exportTarget(raw)) ? exportTarget(raw) : null));
    if (flags.has("target") && (!target || target === "all")) return {ok:false,problem:"ui --target requires a named agent"};
    if (flags.has("target") && flags.has("share-group")) return {ok:false,problem:"ui --target and --share-group are mutually exclusive"};
    if (flags.has("isolated") && !target) return {ok:false,problem:"ui --isolated requires --target"};
    const dbPath = target || flags.has("share-group") ? agentMemoryPath(target ?? "project",flags,env) :
      dbFlag === undefined ? selectedCliDatabasePath(env) : resolve(dbFlag.replace(/^~(?=$|[\\/])/, homedir()));
    const selectedGroup = flagString(flags, "share-group");
    if (selectedGroup && isValidAgentGroupName(selectedGroup)) assertAgentGroupLocation(dbPath, selectedGroup);
    return { ok: true, port, dbPath };
  } catch (error) {
    return { ok: false, problem: (error as Error).message };
  }

}

async function uiCommand(args: ParsedArgs): Promise<void> {
  if (args.flags.has("manage-agents") && args.flags.get("manage-agents") !== true) fail("--manage-agents is a switch and does not take a value");
  const management = args.flags.has("manage-agents");
  const profilePath=flagString(args.flags,"profiles");
  if(args.flags.has("profiles")&&(!management||!profilePath))fail("Use --profiles <path.json> with --manage-agents.");
  const profiles=profilePath?(await import("./studio-profiles.js")).readLaunchProfiles(profilePath):[];
  const managerCwd = process.cwd();
  const managerCli = join(PACKAGE_ROOT, "dist", "cli.js");
  if (management && (isRunningFromNpxCache() || !existsSync(managerCli))) fail("Agent management requires a stable installed/compiled CortexDB CLI");
  // Never inherit an old browser-control token. Only this explicit launch can
  // enable the local configuration manager, and no token is passed to build.
  const childEnv = {...process.env};
  for (const key of Object.keys(childEnv)) if(key.toUpperCase().startsWith("CORTEXDB_GROUP_MANAGER_")) delete childEnv[key];
  const options = resolveUiOptions(args.flags, args.positionals);

  if (!options.ok) fail(options.problem);

  const { port, dbPath } = options;
  const selection=flagString(args.flags,"share-group");
  // Pin the managed group guard for the Inspector's database connection too.
  // Do not let a stale inherited group marker redirect another selected library.
  for(const key of Object.keys(childEnv)) if(key.toUpperCase()==="CORTEXDB_AGENT_GROUP") delete childEnv[key];
  if(selection&&isValidAgentGroupName(selection)) childEnv.CORTEXDB_AGENT_GROUP=selection;

  ensureParentDirectory(dbPath);
  process.env.CORTEXDB_PATH = dbPath;
  if (args.flags.has("encrypt")) {process.env.CORTEXDB_ENCRYPT = "1"; childEnv.CORTEXDB_ENCRYPT = "1";}

  const packageRoot = PACKAGE_ROOT;
  const nextBin = resolveNextBin(packageRoot);

  line();
  line(bold("cortexdb ui"));
  line(dim(`  db:   ${dbPath}`));
  line(dim(`  root: ${packageRoot}`));
  line();

  if (!existsSync(dbPath)) {
    line(yellow("  the database does not exist yet; the inspector will open an empty database"));
    line();
  }

  if (nextBin === null) {
    fail(
      `could not find the Next.js binary under ${join(packageRoot, "node_modules", "next")}.\n` +
        `  Run \`npm install\` in ${packageRoot}, or use \`cortexdb mcp\` for the stdio server\n` +
        `  (which does not need the web inspector).`
    );
  }

  if (!existsSync(join(packageRoot, ".next", "BUILD_ID"))) {
    line(dim("  no .next build found; building the inspector (this takes a minute)"));
    line();

    const built = spawnSync(process.execPath, [nextBin, "build", "--webpack"], {
      cwd: packageRoot,
      stdio: "inherit",
      env: { ...childEnv, NODE_ENV: "production", CORTEXDB_PATH: dbPath },
    });

    if (built.status !== 0) {
      fail(
        `the inspector failed to build (exit ${built.status ?? "unknown"}). ` +
          `Run \`npm run build:web\` in ${packageRoot} to see the full output.`
      );
    }

    line();
  }

  const url = `http://127.0.0.1:${port}/studio${management?"#network":""}`;

  line();
  line(`  ${green("▸")} ${bold(url)}`);
  line();
  if (management) {
    const token = randomBytes(32).toString("hex");
    if(profiles.length)childEnv.CORTEXDB_GROUP_MANAGER_PROFILES=JSON.stringify(profiles);
    Object.assign(childEnv,{CORTEXDB_GROUP_MANAGER_TOKEN:token,CORTEXDB_GROUP_MANAGER_CWD:managerCwd,CORTEXDB_GROUP_MANAGER_CLI:managerCli});
    line(yellow("  Local Agent configuration manager explicitly enabled for this Inspector session."));
    line(bold("  Connection code: "+token));
    line(dim("  In Studio, choose Connect locally and enter this private code. Stop the server to invalidate it."));
    line(dim("  The code grants local configuration preview/apply; never share it. Config changes require review and restart."));
  }
  line(dim("  Ctrl-C to stop."));
  line();

  // `next start` blocks. Hand the terminal to it rather than proxying, so Ctrl-C and the
  // server's own output behave exactly as they would if the user had typed the command.
  const started = spawnSync(
    process.execPath,
    [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: packageRoot,
      stdio: "inherit",
      env: { ...childEnv, NODE_ENV: "production", CORTEXDB_PATH: dbPath },
    }
  );

  if (started.error) fail(`could not launch the inspector: ${started.error.message}`);

  if (started.status !== 0 && started.status !== null) {
    fail(`the inspector exited with code ${started.status}. Is port ${port} already in use?`);
  }
}

async function watchConfigCommand(args: ParsedArgs): Promise<void> {
  const rawInterval = args.flags.get("interval-ms");
  const interval = rawInterval === undefined ? 5000 : Number(rawInterval);
  if (args.positionals.length < 1 || args.positionals.length > 20 ||
      !Number.isInteger(interval) || interval < 1000 || interval > 3600000) {
    fail("usage: cortexdb config-watch <path...> [--interval-ms 1000–3600000] [--once] (1–20 files)");
  }
  const { configChangeScanner } = await import("./config-watch.js");
  const scan = configChangeScanner(args.positionals);
  const publish = () => {
    for (const event of scan()) line(JSON.stringify(event));
  };
  if (args.flags.get("once") === true) {
    publish();
    return;
  }
  const { watchCapture } = await import("../ingest/watch.js");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await watchCapture(args.positionals, interval, controller.signal, async () => publish(), { directories: false });
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function syncSnapshotCommand(args: ParsedArgs): Promise<void> {
  const directory = flagString(args.flags, "dir");
  const keyFile = flagString(args.flags, "key-file");
  if (!directory?.trim() || !keyFile?.trim()) fail("--dir and --key-file require paths");
  const sync = await import("../storage/sync-snapshot.js");
  await sync.requireOutsideSyncDir(keyFile, directory);

  if (args.command === "sync-init-key") {
    if (args.positionals.length) fail("usage: cortexdb sync-init-key --dir <sync-folder> --key-file <local-key-file>");
    await sync.initializeSyncKey(keyFile);
    line(JSON.stringify({ key_file: resolve(keyFile) }));
    return;
  }

  const db = flagString(args.flags, "db");
  if (!db?.trim()) fail("--db requires an explicit local database path");
  const key = await sync.syncKey(keyFile);
  if (args.command === "sync-watch") {
    const rawInterval = args.flags.get("interval-ms");
    const intervalMs = rawInterval === undefined ? 60_000 : Number(rawInterval);
    if (args.positionals.length || !Number.isSafeInteger(intervalMs) || intervalMs < 5000 || intervalMs > 3_600_000) {
      fail("usage: cortexdb sync-watch --db <file> --dir <sync-folder> --key-file <file> [--interval-ms 5000–3600000] [--once]");
    }
    const { watchSyncExports } = await import("./sync-watch.js");
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await watchSyncExports({ database: resolve(db), directory, key, intervalMs,
        once: args.flags.get("once") === true, signal: controller.signal, publish: (event) => line(JSON.stringify(event)),
      });
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
    return;
  }
  if (args.command === "sync-merge") {
    const [base, remote] = args.positionals;
    const resolutions = flagString(args.flags, "resolve");
    const receipt = flagString(args.flags, "apply");
    const output = flagString(args.flags, "out");
    if (!base || !remote || args.positionals.length !== 2 || Boolean(receipt) !== Boolean(output) ||
        (args.flags.has("resolve") && !resolutions) || (args.flags.has("apply") && !receipt) ||
        (args.flags.has("out") && !output)) {
      fail("usage: cortexdb sync-merge <base-snapshot> <remote-snapshot> --db <file> --dir <sync-folder> --key-file <file> [--resolve <json>] [--apply <receipt> --out <new-db>]");
    }
    const { mergeSnapshots } = await import("./sync-merge-command.js");
    line(JSON.stringify(await mergeSnapshots({ base, remote, database: db, directory, key, resolutions, receipt, output })));
    return;
  }
  if (args.command === "sync-migrate-backups") {
    if (args.positionals.length) fail("usage: cortexdb sync-migrate-backups --db <file> --dir <sync-folder> --key-file <file> [--dry-run]");
    const preview = args.flags.get("dry-run") === true;
    const summary = await sync.migrateSyncBackups(resolve(db), directory, key, preview, (event) => line(JSON.stringify(event)));
    line(JSON.stringify({ summary }));
    if (summary.failed > 0) process.exitCode = 1;
    return;
  }
  if (args.command === "sync-export") {
    if (args.positionals.length) fail("usage: cortexdb sync-export --db <file> --dir <sync-folder> --key-file <file>");
    const snapshot = await sync.exportSyncSnapshot(resolve(db), directory, key);
    line(JSON.stringify({ snapshot }));
    return;
  }

  const [snapshot] = args.positionals;
  if (!snapshot || args.positionals.length !== 1) {
    fail("usage: cortexdb sync-restore <snapshot-name> --db <new-file> --dir <sync-folder> --key-file <file>");
  }
  await sync.restoreSyncSnapshot(snapshot, directory, resolve(db), key);
  line(JSON.stringify({ database: resolve(db) }));
}

async function databaseCommand(args: ParsedArgs): Promise<void> {
  const { inspectDatabase, inspectReceiptPrivacy, checkpointDatabase, copyDatabase, importCollisionDetails } = await import("../storage/maintenance.js");
  const override = flagString(args.flags, "db");
  if (args.flags.has("db") && !override?.trim()) fail("--db requires a path");
  if (args.command === "db-privacy-check") {
    if (!override?.trim() || args.positionals.length || [...args.flags.keys()].some(key => key !== "db")) {
      fail("usage: cortexdb db-privacy-check --db <existing-database>");
    }
    const report = inspectReceiptPrivacy(resolvedDbPath(args.flags));
    line(JSON.stringify(report, null, 2));
    if (report.status === "review_required") process.exitCode = 2;
    else if (report.status === "unavailable") process.exitCode = 1;
    return;
  }
  const database = resolvedDbPath(args.flags);

  if (args.command === "db-graph-snapshot") {
    if (!existsSync(database)) fail("db-graph-snapshot requires an existing database");
    if (args.positionals.length) fail("usage: cortexdb db-graph-snapshot --db <file>");
    const service = await openService(database, new Map([...args.flags, ["graph-cache", true]]));
    try {
      line(JSON.stringify(service.graphCacheStatus()));
    } finally {
      service.close();
    }
    return;
  }

  if (args.command === "db-file-rotate") {
    const [destination] = args.positionals;
    const newKeyFile = flagString(args.flags, "new-key-file");
    if (!destination || args.positionals.length !== 1 || !newKeyFile?.trim() || !override?.trim()) {
      fail("usage: cortexdb db-file-rotate <new-database> --db <encrypted-database> --new-key-file <existing-key-file>");
    }
    const { databaseFileKey } = await import("../storage/database-connection.js");
    const oldKey = databaseFileKey();
    const newKey = databaseFileKey({ CORTEXDB_FILE_KEY_FILE: newKeyFile })!;
    if (!oldKey || oldKey.equals(newKey)) fail("Set the current file key and provide a different new key.");
    await copyDatabase(database, resolve(destination), { sourceFileKey: oldKey, destinationFileKey: newKey });
    line(JSON.stringify({ database: resolve(destination), file_key_rotated: true }));
    return;
  }

  if (args.command === "db-file-encrypt") {
    const [destination] = args.positionals;
    if (!destination || args.positionals.length !== 1 || !override?.trim()) {
      fail("usage: cortexdb db-file-encrypt <new-database> --db <existing-plaintext-database>");
    }
    const { databaseFileKey } = await import("../storage/database-connection.js");
    const key = databaseFileKey();
    if (!key) fail("Set CORTEXDB_FILE_KEY_FILE to an existing file key before migrating a database.");
    await copyDatabase(database, resolve(destination), { sourceFileKey: null, destinationFileKey: key });
    line(JSON.stringify({ database: resolve(destination), file_encrypted: true }));
    return;
  }

  if (args.command === "db-check") {
    if (args.positionals.length) fail("usage: cortexdb db-check [--db <path>]");
    const result = inspectDatabase(database);
    line(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (args.command === "db-checkpoint") {
    if (args.positionals.length) fail("usage: cortexdb db-checkpoint [--db <path>]");
    line(JSON.stringify(checkpointDatabase(database), null, 2));
    return;
  }

  if (args.command === "db-rotate-key") {
    // ROTATION NEEDS TWO KEYS, AND THEY MUST NOT BOTH COME FROM THE AMBIENT ENVIRONMENT.
    //
    // Reading the old key from CORTEXDB_ENCRYPTION_KEY and then writing a new one over the same variable would make the
    // second half of the operation impossible to distinguish from the first if anything went wrong. So the old key is read
    // from the environment as usual, and the NEW key is either generated or supplied explicitly -- never inferred.
    if (args.positionals.length) fail("usage: cortexdb db-rotate-key [--db <path>] [--new-key-file <path>] [--dry-run]");
    if (args.flags.has("new-key-file") && !flagString(args.flags, "new-key-file")?.trim()) {
      fail("--new-key-file requires a path");
    }
    const { openDatabaseForRotation } = await import("../storage/rotation-cli.js");
    const outcome = await openDatabaseForRotation(database, {
      newKeyFile: flagString(args.flags, "new-key-file"),
      dryRun: args.flags.get("dry-run") === true,
    });
    line(JSON.stringify(outcome, null, 2));
    if (!outcome.ok) process.exitCode = 1;
    return;
  }

  if (args.command === "db-seal-vectors") {
    if (args.positionals.length || !args.flags.has("db")) fail("usage: cortexdb db-seal-vectors --db <path>");
    if (!existsSync(database)) fail("db-seal-vectors requires an existing database");
    const flags = new Map(args.flags).set("encrypt", true);
    const service = await openService(database, flags);
    try {
      line(JSON.stringify(service.store.embeddingEncryptionCoverage()));
    } finally {
      service.close();
    }
    return;
  }

  // EXPORT AND IMPORT ARE A SEPARATE FAMILY FROM SNAPSHOT/RESTORE, and the distinction is worth stating in code.
  // `db-backup` copies the SQLite file, which is only readable by this engine. `db-export` writes a documented,
  // versioned JSON document that another tool can read, and `db-import` merges one into a store. Snapshot is for
  // self-recovery; export is for the user owning their data.
  // MARKDOWN IS A REVIEW FORMAT, NOT A BACKUP. It exists so a person can read what an agent remembered, correct it
  // in an editor, and put it back. Everything it cannot carry is printed on successful export, because a user who
  // treats it as a backup would lose the transaction clock and every edge weight.
  if (args.command === "md-export" || args.command === "md-import") {
    const { MemoryService } = await import("../storage/service.js");
    const { exportMarkdown, importMarkdown } = await import("../storage/markdown.js");
    const { readFileSync, writeFileSync } = await import("node:fs");

    if (args.command === "md-export") {
      const [target] = args.positionals;
      if (!target) fail("usage: cortexdb md-export <file.md> [--db <path>] [--current-only]");

      const service = await openService(database, args.flags);
      try {
        const result = exportMarkdown(service.allNodesAsNodes(), {
          includeHistorical: !args.flags.has("current-only"),
        });
        const destination = resolve(target.replace(/^~(?=$|[\\/])/, homedir()));
        writeFileSync(destination, result.markdown, "utf8");
        line(`Markdown export: ${result.exported} fact(s) -> ${destination}`);
        line("");
        line(dim("This format is for review and editing, not backup. It cannot carry:"));
        for (const item of result.lossy) line(dim(`  - ${item}`));
        line(dim("Use `cortexdb db-export` for a lossless copy."));
      } finally {
        service.close();
      }
      return;
    }

    const [file] = args.positionals;
    if (!file || args.positionals.length !== 1) {
      fail("usage: cortexdb md-import <file.md> [--db <path>] [--dry-run]");
    }
    const source = resolve(file.replace(/^~(?=$|[\\/])/, homedir()));
    const parsed = importMarkdown(readFileSync(source, "utf8"));

    // Warnings are printed on every path, including a successful import. A hand-edited file usually has something
    // the parser could not use, and hiding that would make the import look cleaner than it was.
    if (parsed.warnings.length > 0) {
      line(dim(`${parsed.warnings.length} line(s) could not be used:`));
      for (const warning of parsed.warnings) line(dim(`  - ${warning}`));
      line("");
    }

    if (args.flags.has("dry-run")) {
      line(JSON.stringify({ facts: parsed.facts.length, dry_run: true }, null, 2));
      return;
    }

    const service = await openService(database, args.flags);
    try {
      let inserted = 0;
      for (const fact of parsed.facts) {
        // A fact with no id gets one assigned by the write path, which is correct for a hand-written line: the
        // user did not claim an identity, so inventing a stable one would be wrong.
        const result = service.upsert({
          ...(fact.id === undefined ? {} : { id: fact.id }),
          content: fact.content,
          ...(fact.valid_from === undefined ? {} : { valid_from: fact.valid_from }),
          ...(fact.source_authority === undefined
            ? {}
            : { source: fact.source_authority as "USER_STATED" | "AI_INFERRED" }),
          ...(fact.is_guardrail === undefined ? {} : { is_guardrail: fact.is_guardrail }),
        });
        if (result.node.id) inserted++;
      }
      line(`imported ${inserted} fact(s) from ${source}`);
    } finally {
      service.close();
    }
    return;
  }
  if (args.command === "db-export" || args.command === "db-import") {
    const { parseExport, parseJsonl, toJsonlLines, planImport } = await import("../storage/portability.js");
    const { readFileSync, writeFileSync } = await import("node:fs");

    if (args.command === "db-export") {
      const [target] = args.positionals;
      if (!target) fail("usage: cortexdb db-export <file.json|file.jsonl> [--db <path>]");

      const service = await openService(database, args.flags);
      try {
        const document = service.exportStore();
        const destination = resolve(target.replace(/^~(?=$|[\\/])/, homedir()));
        // JSONL when the caller asked for it, JSON otherwise. The extension is the whole signal, because a second
        // flag for a one-character difference invites the wrong combination.
        const jsonl = destination.endsWith(".jsonl") || destination.endsWith(".ndjson");
        const body = jsonl ? toJsonlLines(document).join("\n") + "\n" : JSON.stringify(document, null, 2);
        writeFileSync(destination, body, "utf8");
        line(
          `${jsonl ? "JSONL" : "JSON"} export: ${document.counts.nodes} facts, ${document.counts.edges} edges -> ${destination}`,
        );
      } finally {
        service.close();
      }
      return;
    }

    const [file] = args.positionals;
    if (!file || args.positionals.length !== 1) {
      fail("usage: cortexdb db-import <file.json|file.jsonl> [--db <path>] [--replace] [--dry-run] [--format mem0|graphiti|claudemem --source <slug> [--user <id>|--group <id>|--project <name>]]");
    }
    const source = resolve(file.replace(/^~(?=$|[\\/])/, homedir()));
    const format = flagString(args.flags, "format");
    if (args.flags.has("format") && format !== "mem0" && format !== "graphiti" && format !== "claudemem") {
      fail("--format must be mem0, graphiti, or claudemem when supplied");
    }
    let document: ReturnType<typeof parseExport>;
    let conversion: { redacted: number; excluded: number } | undefined;
    if (format === "mem0" || format === "graphiti" || format === "claudemem") {
      const namespace = flagString(args.flags, "source");
      const user = flagString(args.flags, "user");
      const group = flagString(args.flags, "group");
      const project = flagString(args.flags, "project");
      if (!namespace) fail(`${format} import requires --source <slug>`);
      if (format === "mem0" && args.flags.has("user") && !user) fail("Mem0 import requires a value for --user when used");
      if (format === "graphiti" && args.flags.has("group") && !group) fail("Graphiti import requires a value for --group when used");
      if (format === "claudemem" && args.flags.has("project") && !project) fail("Claude-Mem import requires a value for --project when used");
      if (!override?.trim() && !process.env.CORTEXDB_PATH?.trim()) fail(`${format} import requires an explicit project database`);
      const { readBoundedFile } = await import("../ingest/bounded-file.js");
      const bytes = readBoundedFile(source, 32 * 1024 * 1024, `${format} input is limited to 32 MiB per import.`);
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      const observedAt = new Date().toISOString();
      const converted = format === "mem0"
        ? (await import("../storage/mem0-import.js")).convertMem0(parsed, { source: namespace, user, observedAt })
        : format === "graphiti"
          ? (await import("../storage/importers.js")).convertGraphiti(parsed, { source: namespace, group, observedAt })
          : (await import("../storage/importers.js")).convertClaudeMem(parsed, { source: namespace, project, observedAt });
      document = converted.document;
      conversion = { redacted: converted.redacted, excluded: converted.excluded };
    } else {
      const raw = readFileSync(source, "utf8");
      document = source.endsWith(".jsonl") || source.endsWith(".ndjson")
        ? parseJsonl(raw) : parseExport(JSON.parse(raw));
    }

    if (args.flags.has("dry-run")) {
      const { collisions, blocked } = importCollisionDetails(database, document);
      const plan = planImport(document, collisions);
      // Keep `edges` as the input total for compatibility. Separately show
      // edges that can actually be imported and IDs that even --replace cannot restore.
      const importableEdges = document.edges.filter(({ from, to }) => !blocked.has(from) && !blocked.has(to)).length;
      line(JSON.stringify({ ...plan, importableEdges, unreplaceable: [...blocked], ...conversion, dry_run: true }, null, 2));
      return;
    }

    const service = await openService(database, args.flags);
    try {
      const report = service.importStore(document, { onCollision: args.flags.has("replace") ? "replace" : "skip" });
      if (conversion) {
        line(JSON.stringify({ ...report, ...conversion }));
        return;
      }
      line(
        `imported ${report.inserted} facts (${report.skipped} skipped as existing or reserved) and ${report.edges} edges`,
      );
    } finally {
      service.close();
    }
    return;
  }
  // ---- backup and restore -------------------------------------------------------------------------------------------
  //
  // `db-backup` WITHOUT A PATH NOW ROTATES. Passing a path still writes exactly that file, because a script that names its own
  // snapshot must not have it renamed underneath. Omitting the path means "take a timestamped snapshot and enforce the policy",
  // which is the form that can run from a scheduler without filling a disk.
  const [file] = args.positionals;
  if (args.command === "db-backup" && file === undefined) {
    const { listSnapshots, planPrune, applyPrune, snapshotName } = await import("../storage/backup-retention.js");
    const keep = args.flags.has("keep") ? Number(flagString(args.flags, "keep")) : undefined;
    const maxAgeMs = args.flags.has("max-age-ms") ? Number(flagString(args.flags, "max-age-ms")) : undefined;
    const policy = { keep, maxAgeMs };
    const invalid = planPrune([], policy).refused;
    if (invalid !== undefined) fail(invalid);

    const takenAt = Date.now();
    const target = resolve(dirname(database), snapshotName(database, takenAt));
    const dryRun = args.flags.get("dry-run") === true;
    // Keep the old snapshots until a new copy is durable. Simulate that copy in a preview.
    if (!dryRun) await copyDatabase(database, target);
    const snapshots = listSnapshots(resolve(database));
    if (dryRun && !existsSync(target)) snapshots.push({ path: target, takenAt, bytes: 0 });
    const plan = planPrune(snapshots, policy, takenAt, target);
    if (plan.refused) fail(plan.refused);
    const applied = dryRun ? plan : applyPrune(plan);
    line(
      JSON.stringify(
        {
          snapshot: target,
          kept: applied.kept.length,
          removed: applied.removed.map((entry) => entry.path),
          wouldRemove: applied.wouldRemove.map((entry) => entry.path),
          dryRun,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!file || args.positionals.length !== 1) {
    fail(`usage: cortexdb ${args.command} <snapshot-path> [--db <path>]`);
  }
  if (args.command === "db-backup" && ["keep", "max-age-ms", "dry-run"].some((flag) => args.flags.has(flag))) {
    fail("The rotation options --keep, --max-age-ms and --dry-run require a backup without a destination path.");
  }
  const snapshot = resolve(file.replace(/^~(?=$|[\\/])/, homedir()));
  const restore = args.command === "db-restore";
  await copyDatabase(restore ? snapshot : database, restore ? database : snapshot);
  line(restore ? resolve(database) : snapshot);
}

// ---------------------------------------------------------------------------- help

function helpCommand(): void {
  line();
  line(bold("cortexdb") + dim(" — deterministic AI memory engine"));
  line();
  line(bold("USAGE"));
  line("  cortexdb <command> [options]");
  line();
  line(bold("COMMANDS"));
  line(`  install      Register the MCP server with your AI agents`);
  line(`  init-rules   Write the Memory & Guardrail Protocol into AGENTS.md / CLAUDE.md`);
  line(`  ui           Open the web inspector against your global memory database`);
  line(`  mcp          Run the MCP server on stdio (used by agents, not by you)`);
  line(`  serve        Run the REST API (--port, --host, --token, --openapi)`);
  line(`               rate limiting: CORTEXDB_HTTP_RATE_LIMIT and CORTEXDB_HTTP_RATE_WINDOW_MS`);
  line(`  doctor       Check server, database and agent configs (--target, --project-only, --probe, --json)`);
  line(`  capture-watch  Watch documents, emit JSON Lines or submit for review (--queue with --db or --rest, --once, --state)`);
  line(`                 All capture commands support --queue --db <file> or --queue --rest <origin> --tenant <id> --project <id> --token-file <path>`);
  line(`                 Optional exact constraints: --task-os, --task-arch, --task-engine, --task-version`);
  line(`                 Group submissions with --task-id <uuid> --task-stage plan|outcome|failure|cause|fix|verification`);
  line(`  capture-file   Extract candidates from local text, HTML, PDF and DOCX files (<path...>)`);
  line(`  capture-tests  Extract test outcomes and candidates from local JUnit XML reports (<path...>)`);
  line(`  hooks             Preview project hooks --agent codex|claude --db <file> [--guard] [--remove] [--apply]`);
  line(`  hook-context      Return local project memory references for an Agent prompt hook`);
  line(`  hook-guard        Check project rules before supported Agent shell actions`);
  line(`  Named profiles    workbuddy, kimi-code, minimax-code, pi (MCP adapter), zcode, antigravity, codebuddy, qoder, mcp-json`);
  line(`  mcp-config        Print a native agent configuration (JSON, Codex TOML or DSH overlay) without writing`);
  line(`  memory-group      Add/remove named project memory groups without changing private registrations`);
  line(`                   join|leave|export|probe <group> --target <agent> [--dry-run]; status [--json]`);
  line(`                   join/export: --access read-only|read-write. Only explicit access may change an existing role.`);
  line(`                   batch --plan <file.json> --dry-run OR --confirm <receipt>`);
  line(`  project-token     List, issue, rotate or revoke credentials (--dir, --tenant, --project, --role or --actor)`);
  line(`  project-init      Create private project credentials (--dir, --tenant, --project, --require-review, --systemd)`);
  line(`  mcp-proxy         Use a shared CortexDB from a stdio client without opening SQLite`);
  line(`  capture-local-model  Select candidate lines with an installed local language model`);
  line(`  capture-ocr    Extract candidates from local scans or images (<path...>, --lang, --ocr-engine)`);
  line(`  capture-git-diff  Capture local commit file and line counts ([HEAD|commit ...], --repo)`);
  line(`  db-merge       Preview or apply a manual duplicate merge (--db, --keep, --apply)`);
  line(`  db-consolidate  Report duplicates and retention actions (--db, --policy, --archive, --interval-ms, --semantic)`);
  line(`  db-check     Inspect database and audit log integrity`);
  line(`  db-privacy-check --db <file>  Read-only aggregate audit of erased request fingerprints`);
  line(`  db-checkpoint  Run a passive WAL checkpoint`);
  line(`  md-export    Write an editable Markdown view of the memory`);
  line(`  model-install <directory> [--dtype q8|q4] [--mirror]  Install verified multilingual ONNX weights`);
  line(`  md-import    Import facts from an edited Markdown file`);
  line(`  db-export    Write a portable JSON/JSONL export of every fact and edge`);
  line(`  db-import    Merge an export into a database (--dry-run reports first)`);
  line(`  db-backup    Copy a live database or rotate snapshots with --keep and --max-age-ms`);
  line(`  sync-init-key / sync-export / sync-restore   Share encrypted snapshots via a sync folder`);
  line(`  sync-migrate-backups   Encrypt historical rotating backups in a sync folder`);
  line(`  sync-merge            Preview and reconcile two synchronized SQLite replicas`);
  line(`  sync-watch            Publish an encrypted snapshot when project data changes`);
  line(`  config-watch      Report changes to explicitly selected local config files as JSON Lines`);
  line(`  db-file-key-init / db-file-encrypt   Generate a whole-database key or encrypt a new copy`);
  line(`  db-file-rotate        Copy a database under a new whole-file key`);
  line(`  db-graph-snapshot  Build or inspect a reusable packed graph index`);
  line(`               with no path it rotates: writes a timestamped snapshot and keeps the newest 7 (--keep N)`);
  line(`  db-restore   Restore a snapshot to a new database file`);
  line(`  db-rotate-key  Rotate the key for facts, encrypted history and vectors (--dry-run reports first)`);
  line(`  db-seal-vectors  Encrypt and scrub an existing SQLite vector cache (--db <path>)`);
  line(`               old key: CORTEXDB_ENCRYPTION_KEY or CORTEXDB_KEY_FILE; new key: --new-key-file, else generated`);
  line(`  --encrypt    Encrypt new fact text and upgrade the vector cache when opening a writable database`);
  line();
  line(bold("INSTALL OPTIONS"));
  line(`  --core-tools      advertise canonical MCP tools only (install and mcp-config)`);
  line(`  --target <name>   all (default), ${agentDefinitions().map((a) => a.id).join(", ")}`);
  line(`  --create          Write config files for agents that are not installed yet`);
  line(`  --project         Also write generic ./.mcp.json; requires explicit shared database selection`);
  line(`  --project-only    Write only the selected agent’s native workspace config; requires --target`);
  line(`  --config <path>   Explicit custom config location for a named target; no project options`);
  line(`  --audit-log       Record install configuration operations in a local JSONL file`);
  line(`  --db <path>       Explicit database override (may share between agents)`);
  line(`  --share-group <name>  Opt-in shared memory group; use the same name for selected agents`);
  line(`  --isolated       Select the private Agent database, ignoring inherited database overrides`);
  line(`  Default: independent ~/.cortexdb/agents/<agent>/memory.db; existing files are never merged.`);
  line(`  Unselected clients retain their settings; a matching group name may already contain memories.`);
  line(`  --dry-run         Show what would change without writing`);
  line();
  line(bold("UI OPTIONS"));
  line(`  --port <number>   Port for the inspector (default 3333)`);
  line(`  --db <path>       Database to inspect (legacy default ${defaultDatabasePath()})`);
  line(`  --target <agent>  Inspect the named Agent's private memory`);
  line(`  --share-group <name>  Inspect the selected shared memory group`);
  line(`  studio          Open conversations and shared memory spaces (alias of ui)`);
  line(`  --manage-agents  Explicitly enable session-authenticated local Agent configuration manager`);
  line(`  --profiles FILE  Named Codex, Claude Code and Gemini CLI profile roots for the local manager`);
  line(`  memory-group verify GROUP --roles read-write,read-only   Check isolated MCP readback and access`);
  line();
  line(bold("EXAMPLES"));
  line(dim("  cortexdb install"));
  line(dim("  cortexdb install --target cursor --create"));
  line(dim("  cortexdb init-rules"));
  line(dim("  cortexdb ui"));
  line(dim("  cortexdb ui --port 4000"));
  line(dim("  cortexdb doctor"));
  line(dim("  cortexdb doctor --target codex --probe  # read-only local MCP discovery"));
  line(dim("  cortexdb doctor --target codex --json   # machine-readable readiness"));
  line();
}

// ---------------------------------------------------------------------------- main

export async function run(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (["install", "init-rules", "init"].includes(args.command) &&
      (args.flags.get("help") === true || args.flags.get("h") === true)) {
    helpCommand();
    return;
  }

  switch (args.command) {
    case "install":
      installCommand(args);
      return;
    case "init-rules":
    case "init":
      initRulesCommand(args);
      return;
    case "doctor":
      await doctorCommand(args);
      return;
    case "studio":
    case "ui":
      await uiCommand(args);
      return;
    case "mcp":
      await mcpCommand(args);
      return;
    case "serve":
      await serveCommand(args);
      return;
    case "project-token": {
      const { manageProjectToken } = await import("./project-init.js");
      line(JSON.stringify(manageProjectToken(args.positionals, args.flags)));
      return;
    }
    case "project-init": {
      const directory = flagString(args.flags, "dir");
      const tenant = flagString(args.flags, "tenant");
      const project = flagString(args.flags, "project");
      const valid = [...args.flags].every(([key, value]) =>
        ["dir", "tenant", "project"].includes(key) || (["require-review", "systemd"].includes(key) && value === true));
      if (!directory || !tenant || !project || !valid || args.positionals.length) {
        fail("usage: cortexdb project-init --dir <new-directory> --tenant <tenant> --project <project> [--require-review] [--systemd]");
      }
      const { initializeProject } = await import("./project-init.js");
      const file = initializeProject(directory, tenant, project, args.flags.has("require-review"), args.flags.has("systemd"));
      line(`Created ${file}. Keep *.token private and distribute only the required role.`);
      return;
    }
    case "mcp-proxy": {
      const upstream = flagString(args.flags, "upstream");
      const tokenFile = flagString(args.flags, "token-file");
      if (!upstream || !tokenFile || args.positionals.length) {
        fail("usage: cortexdb mcp-proxy --upstream <mcp-url> --token-file <path>");
      }
      const { startProjectProxy } = await import("../mcp/project-proxy.js");
      startProjectProxy(upstream, tokenFile);
      return;
    }
    case "mcp-config":
      mcpConfigCommand(args);
      return;
    case "memory-group": {
      if (isRunningFromNpxCache() && (args.positionals[0] === "join" || args.positionals[0] === "batch" || args.positionals[0] === "export")) {
        fail("Install CortexDB at a stable path before generating or applying group registrations");
      }
      const {runMemoryGroup} = await import("./agent-group-command.js");
      await runMemoryGroup(args.positionals,args.flags,resolveMcpServerPath());
      return;
    }
    case "hooks": {
      const { configureHooks } = await import("./project-hooks.js");
      for (const [key, value] of args.flags) {
        if (["db", "agent", "project", "environment", "principal"].includes(key)) {
          if (typeof value !== "string" || !value.trim()) fail("Missing value for --" + key);
        } else if (!["apply", "remove", "guard"].includes(key) || value !== true) {
          fail("Unexpected hooks option: --" + key);
        }
      }
      if (args.positionals.length) fail("Use hooks --agent codex|claude --db <file> [--guard] [--remove] [--apply]");
      if (isRunningFromNpxCache() && args.flags.has("apply")) fail("Install CortexDB at a stable path before registering hooks");
      line(JSON.stringify(configureHooks(process.cwd(), flagString(args.flags, "agent") ?? "", flagString(args.flags, "db") ?? "", {
        guard: args.flags.has("guard"), remove: args.flags.has("remove"), apply: args.flags.has("apply"),
        scope: {
          project: flagString(args.flags, "project"), environment: flagString(args.flags, "environment"),
          principal: flagString(args.flags, "principal"),
        },
      })));
      return;
    }
    case "hook-guard": {
      const { hookGuard } = await import("./hook-context.js");
      line(JSON.stringify(await hookGuard(flagString(args.flags, "db") ?? "", process.stdin, {
        principal: flagString(args.flags, "principal"),
        project: flagString(args.flags, "project"),
        environment: flagString(args.flags, "environment"),
      })));
      return;
    }
    case "hook-context": {
      const dbPath = flagString(args.flags, "db");
      if (dbPath === undefined) {
        line("{}");
        return;
      }
      const { hookContext } = await import("./hook-context.js");
      line(JSON.stringify(await hookContext(dbPath, process.stdin)));
      return;
    }
    case "capture-local-model":
      await captureLocalCandidatesCommand(args);
      return;
    case "capture-ocr":
      await captureOcrCommand(args);
      return;
    case "capture-git-diff":
      await captureGitDiffCommand(args);
      return;
    case "capture-tests":
      await captureTestCommand(args);
      return;
    case "capture-watch":
      await captureWatchCommand(args);
      return;
    case "capture-file":
      await captureFileCommand(args);
      return;
    case "db-merge":
      await mergeMemoriesCommand(args);
      return;
    case "db-consolidate":
      await consolidateCommand(args);
      return;
    case "config-watch":
      await watchConfigCommand(args);
      return;
    case "sync-init-key":
    case "sync-export":
    case "sync-restore":
    case "sync-migrate-backups":
    case "sync-merge":
    case "sync-watch":
      await syncSnapshotCommand(args);
      return;
    case "db-file-key-init": {
      const [filename] = args.positionals;
      if (!filename || args.positionals.length !== 1) fail("usage: cortexdb db-file-key-init <new-key-file>");
      const { initializeSyncKey } = await import("../storage/sync-snapshot.js");
      await initializeSyncKey(filename);
      line(JSON.stringify({ key_file: resolve(filename) }));
      return;
    }
    case "model-install": {
      const [directory] = args.positionals;
      const dtypeFlag = flagString(args.flags, "dtype");
      if (!directory || args.positionals.length !== 1 || (args.flags.has("dtype") && !dtypeFlag)) {
        fail("usage: cortexdb model-install <directory> [--dtype q8|q4] [--mirror]");
      }
      const { embeddingDtype } = await import("../engine/embedder.js");
      const { installModel } = await import("./install-model.js");
      const report = await installModel(directory, embeddingDtype(dtypeFlag), {
        mirror: args.flags.get("mirror") === true,
        progress: (message) => process.stderr.write(message + "\n"),
      });
      line(JSON.stringify(report));
      return;
    }
    case "db-graph-snapshot":
    case "db-file-encrypt":
    case "db-file-rotate":
    case "db-check":
    case "db-privacy-check":
    case "db-checkpoint":
    case "md-export":
    case "md-import":
    case "db-export":
    case "db-import":
    case "db-backup":
    case "db-restore":
    case "db-rotate-key":
    case "db-seal-vectors":
      await databaseCommand(args);
      return;
    case "help":
    case "--help":
    case "-h":
      helpCommand();
      return;
    case "version":
    case "--version":
    case "-v": {
      const pkg = JSON.parse(
        readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")
      ) as { version?: string };
      line(pkg.version ?? "unknown");
      return;
    }
    default:
      fail(`unknown command "${args.command}". Run \`cortexdb help\`.`);
  }
}

/**
 * Only auto-run when executed directly, so the module can be imported by tests without
 * launching an MCP server or parsing the test runner's argv.
 */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;

  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const target = realpathSync(entry);
    return self === target;
  } catch {
    // realpath can fail on exotic paths; fall back to a suffix comparison.
    return process.argv[1].endsWith("cli.js") || process.argv[1].endsWith("cli.ts");
  }
}

if (invokedDirectly()) {
  run(process.argv.slice(2)).catch((error) => {
    process.stderr.write(
      `${red("error:")} ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
    );
    process.exit(1);
  });
}
