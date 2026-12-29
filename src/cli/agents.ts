/**
 * Where each supported agent keeps its MCP configuration, and how to decide whether it is
 * installed.
 *
 * WHY THIS IS A TABLE AND NOT A SWITCH. Every agent here differs only in three facts: the
 * file, the format, and whether the file is per-user or per-checkout. Encoding that as data
 * means adding an agent is one entry rather than a new branch in four places, and it means
 * the test suite can iterate the whole set instead of enumerating it by hand.
 *
 * DETECTION IS ADVISORY. A config file that does not exist usually means the agent is not
 * installed, but it also means the user installed it somewhere unusual. `install` therefore
 * warns and can be told to create the file anyway; it never silently decides the user does
 * not want an agent they asked for by name.
 */

import { homedir, platform } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { existsSync, lstatSync, mkdirSync, statSync, realpathSync } from "node:fs";

export type AgentId =
  | "claude-code"
  | "codex"
  | "cursor"
  | "windsurf"
  | "devin"
  | "cline"
  | "roo-code"
  | "copilot"
  | "continue"
  | "claude-desktop"
  | "gemini"
  | "kimi-code"
  | "workbuddy"
  | "qwen-code"
  | "kiro"
  | "opencode";

export type ConfigFormat = "json" | "toml";

export interface AgentDefinition {
  id: AgentId;
  /** Human name for the summary table. */
  label: string;
  format: ConfigFormat;
  /** Write explicit stdio transport and the default tool set for native Copilot. */
  nativeCopilot?: boolean;
  /** OpenCode V2 uses mcp.servers and argv/environment. */
  nativeOpenCode?: boolean;
  /**
   * Candidate config paths in priority order.
   *
   * Several, because the real world has variants: Claude Code has a user-level file and a
   * project-level one, and Cline's location depends on which VS Code build is installed.
   * The first existing candidate wins; if none exist, the first is created.
   */
  candidates: string[];
  /** Extra guidance printed when the file is missing. */
  hint?: string;
  /** True when the file is scoped to a project rather than the user. */
  projectScoped?: boolean;
  /** Invalid explicit profile override must never silently fall back. */
  resolutionError?: string;
}

export interface ResolvedAgent {
  definition: AgentDefinition;
  /** Absolute path that install will read and write. */
  configPath: string;
  /** Whether the file existed before we touched it. */
  existed: boolean;
  /** Which candidate index matched, or -1 when none did. */
  matchedIndex: number;
}

/** Expand `~` and make absolute. Windows paths from `homedir()` are already absolute. */
export function expandPath(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(homedir(), input.slice(2));
  }
  return resolve(input);
}

/**
 * Claude Desktop's config lives in a different place on every OS.
 *
 * These are the documented paths. They are listed rather than derived because deriving them
 * from conventions produces plausible-looking paths that do not exist, and a wrong path in
 * an installer is worse than an honest "I could not find it".
 */
function claudeDesktopCandidates(): string[] {
  const home = homedir();

  switch (platform()) {
    case "darwin":
      return [
        join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
      ];
    case "win32": {
      const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
      return [join(appData, "Claude", "claude_desktop_config.json")];
    }
    default:
      return [
        join(home, ".config", "Claude", "claude_desktop_config.json"),
        // Flatpak and Snap builds use their own roots.
        join(home, ".var", "app", "com.anthropic.Claude", "config", "Claude", "claude_desktop_config.json"),
      ];
  }
}

/** Extension settings in VS Code, VS Code Insiders and VSCodium. */
function editorExtensionCandidates(extension: string, file: string): string[] {
  const home = homedir();
  const system = platform();
  const appData = system === "darwin" ? join(home, "Library", "Application Support")
    : system === "win32" ? process.env.APPDATA ?? join(home, "AppData", "Roaming")
    : process.env.XDG_CONFIG_HOME || join(home, ".config");
  return ["Code", "Code - Insiders", "VSCodium"].map((editor) =>
    join(appData, editor, "User", "globalStorage", extension, "settings", file),
  );
}


/**
 * Claude Code stores the user MCP registry in .claude.json under CLAUDE_CONFIG_DIR
 * when that override is nonempty. A path may be relative to the current directory;
 * a missing directory can be created with explicit --create --force. Never fall back to
 * the user's default profile for an invalid override.
 */
function claudeCodeProfile(): Pick<AgentDefinition, "candidates" | "resolutionError"> {
  const override = process.env.CLAUDE_CONFIG_DIR;
  if (override === undefined || override === "") {
    return { candidates: [join(homedir(), ".claude.json")] };
  }
  const requested = resolve(override);
  const invalid = { candidates: [join(requested, ".claude.json")],
    resolutionError: "Invalid CLAUDE_CONFIG_DIR: expected an accessible profile directory; refusing fallback" };
  try {
    if (!statSync(requested).isDirectory()) return invalid;
    return { candidates: [join(realpathSync(requested), ".claude.json")] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { candidates: [join(requested, ".claude.json")] };
    }
    return invalid;
  }
}

function codexProfile(): Pick<AgentDefinition,"candidates"|"resolutionError"> {
  const override = process.env.CODEX_HOME;
  if (override === undefined || override === "") return {candidates:[join(homedir(),".codex","config.toml")]};
  // Match the official resolver: non-empty override must exist and be a directory,
  // and is canonicalized before use. Do not trim or expand literal path characters.
  const requested=resolve(override);
  try {
    if (!statSync(requested).isDirectory()) throw new Error("not a directory");
    return {candidates:[join(realpathSync(requested),"config.toml")]};
  } catch {
    return {candidates:[join(requested,"config.toml")],resolutionError:"Invalid CODEX_HOME: expected an existing accessible directory; refusing fallback or creation"};
  }
}

// Kiro's CLI V3 ignores invalid profile roots and falls back to ~/.kiro.
// Refuse explicit invalid overrides instead of accidentally writing a different profile.
function kiroProfile(): Pick<AgentDefinition, "candidates" | "resolutionError"> {
  const fallback = join(homedir(), ".kiro", "settings", "mcp.json");
  const override = process.env.KIRO_HOME;
  if (override === undefined || override === "") return { candidates: [fallback] };
  const requested = resolve(override);
  const forbidden = (path: string, home: string) => {
    const fromPath = relative(path, home);
    return path === parse(path).root || fromPath === "" ||
      (!isAbsolute(fromPath) && fromPath !== ".." && !fromPath.startsWith(".." + sep));
  };
  const reject = { candidates: [join(requested, "settings", "mcp.json")],
    resolutionError: "Invalid KIRO_HOME: expected an absolute non-ancestor profile directory; refusing fallback" };
  if (!isAbsolute(override) || forbidden(requested, homedir())) return reject;
  if (existsSync(requested)) {
    try {
      if (!statSync(requested).isDirectory() ||
          forbidden(realpathSync(requested), realpathSync(homedir()))) return reject;
    } catch { return reject; }
  }
  return { candidates: [join(requested, "settings", "mcp.json")] };
}

export function agentDefinitions(): AgentDefinition[] {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      format: "json",
      ...claudeCodeProfile(),
      hint: "Run `claude` once to create the selected profile .claude.json, or pass --create to write it now.",
    },
    {
      id: "codex",
      label: "OpenAI Codex CLI",
      format: "toml",
      ...codexProfile(),
      hint: "Install the Codex CLI and run it once, or pass --create to write ~/.codex/config.toml now.",
    },
    {
      id: "cursor",
      label: "Cursor",
      format: "json",
      candidates: [join(homedir(), ".cursor", "mcp.json")],
      hint: "Open Cursor once to create ~/.cursor, or pass --create.",
    },
    {
      id: "windsurf",
      label: "Windsurf",
      format: "json",
      candidates: [join(homedir(), ".codeium", "windsurf", "mcp_config.json")],
      hint: "Open Windsurf once to create ~/.codeium/windsurf, or pass --create.",
    },
    {
      id: "devin",
      label: "Devin",
      format: "json",
      candidates: [join(platform() === "win32"
        ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
        : process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "devin", "mcp_config.json")],
      hint: "Launch Devin once, then use --create for its user MCP configuration.",
    },
    {
      id: "cline",
      label: "Cline",
      format: "json",
      candidates: process.env.CLINE_MCP_SETTINGS_PATH?.trim()
        ? [expandPath(process.env.CLINE_MCP_SETTINGS_PATH.trim())]
        : process.env.CLINE_DIR?.trim()
          ? [join(expandPath(process.env.CLINE_DIR.trim()), "data", "settings", "cline_mcp_settings.json")]
          : [join(homedir(), ".cline", "data", "settings", "cline_mcp_settings.json"),
            ...editorExtensionCandidates("saoudrizwan.claude-dev", "cline_mcp_settings.json")],
      hint: "Install the Cline extension in VS Code and open it once, or pass --create.",
    },
    {
      id: "roo-code",
      label: "Roo Code",
      format: "json",
      candidates: editorExtensionCandidates("rooveterinaryinc.roo-cline", "mcp_settings.json"),
      hint: "Open the Roo Code global MCP settings once, or pass --create.",
    },
    {
      id: "copilot",
      label: "GitHub Copilot",
      format: "json",
      nativeCopilot: true,
      candidates: [join(process.env.COPILOT_HOME?.trim() || join(homedir(), ".copilot"), "mcp-config.json")],
      hint: "Open Copilot once, or pass --create to write its global MCP configuration.",
    },
    {
      id: "continue",
      label: "Continue",
      format: "json",
      candidates: [join(process.cwd(), ".continue", "mcpServers", "cortexdb.json")],
      projectScoped: true,
      hint: "Pass --create to add CortexDB to this Continue workspace.",
    },
    {
      id: "workbuddy", label: "WorkBuddy", format: "json",
      candidates: [join(homedir(), ".workbuddy", "mcp.json")],
      hint: "Open WorkBuddy MCP settings first or preview --create --dry-run.",
    },
    {
      id: "kimi-code", label: "Kimi Code", format: "json",
      candidates: [join(process.env.KIMI_SHARE_DIR ? expandPath(process.env.KIMI_SHARE_DIR) : join(homedir(), ".kimi"), "mcp.json")],
      hint: "Use the Kimi Code share directory, or preview --create --dry-run.",
    },
    {
      id: "gemini",
      label: "Gemini CLI",
      format: "json",
      candidates: [join(process.env.GEMINI_CLI_HOME?.trim() || homedir(), ".gemini", "settings.json")],
      hint: "Open Gemini CLI once or pass --create; preview with --dry-run.",
    },
    {
      id: "qwen-code",
      label: "Qwen Code",
      format: "json",
      candidates: [join(process.env.QWEN_HOME ? expandPath(process.env.QWEN_HOME) : join(homedir(), ".qwen"), "settings.json")],
      hint: "Run Qwen Code once, or use --project-only for a workspace MCP server.",
    },
    {
      id: "kiro",
      label: "Kiro IDE / CLI",
      format: "json",
      ...kiroProfile(),
      hint: "Open Kiro once, or use --project-only for a workspace MCP server.",
    },
    {
      id: "opencode",
      label: "OpenCode V2",
      format: "json",
      nativeOpenCode: true,
      candidates: [join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "opencode", "opencode.json"), join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "opencode", "opencode.jsonc")],
      hint: "Open OpenCode V2 first, or print a configuration with mcp-config --target opencode.",
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      format: "json",
      candidates: claudeDesktopCandidates(),
      hint: "Install Claude Desktop and launch it once, or pass --create.",
    },
  ];
}

/** Native project paths; absent entry means there is no verified project-only writer. */
export function projectAgentDefinition(definition: AgentDefinition, cwd = process.cwd()): AgentDefinition | null {
  const paths: Partial<Record<AgentId, string[]>> = {
    "claude-code": [".mcp.json"], copilot: [".mcp.json"], cursor: [".cursor/mcp.json"],
    workbuddy: [".workbuddy/mcp.json"],
    codex: [".codex/config.toml"], gemini: [".gemini/settings.json"],
    continue: [".continue/mcpServers/cortexdb.json"],
    "qwen-code": [".qwen/settings.json"], kiro: [".kiro/settings/mcp.json"],
    opencode: [".opencode/opencode.json", ".opencode/opencode.jsonc", "opencode.json", "opencode.jsonc"],
  };
  const candidates = paths[definition.id];
  return candidates ? {...definition, projectScoped: true, candidates: candidates.map(path => join(cwd, path))} : null;
}

/** Project-scoped `.mcp.json`, which several agents read from the working directory. */
export function projectMcpJsonPath(cwd = process.cwd()): string {
  return join(cwd, ".mcp.json");
}

/**
 * Pick the config file for one agent.
 *
 * `matchedIndex` is -1 when nothing existed, in which case the FIRST candidate is the one
 * that would be created. That ordering is deliberate: the first candidate is the primary
 * location, and the later ones are alternative installs which are only preferred when they
 * already exist.
 */
export function resolveAgent(definition: AgentDefinition): ResolvedAgent {
  for (let index = 0; !definition.resolutionError && index < definition.candidates.length; index++) {
    const candidate = expandPath(definition.candidates[index]);
    if (existsSync(candidate)) {
      return { definition, configPath: candidate, existed: true, matchedIndex: index };
    }
  }

  return {
    definition,
    configPath: expandPath(definition.candidates[0]),
    existed: false,
    matchedIndex: -1,
  };
}

export function resolveAllAgents(): ResolvedAgent[] {
  return agentDefinitions().map(resolveAgent);
}

/** Resolve the existing ancestor even when --create will add the profile later. */
export function agentProfileIdentity(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    suffix.unshift(basename(current));
    current = parent;
  }
  const canonical = join(realpathSync(current), ...suffix);
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/** Two profile overrides can silently redirect an Agent to another Agent's private database. */
export function assertDistinctAgentConfig(agent: ResolvedAgent, all: ResolvedAgent[]): void {
  const key = agentProfileIdentity(agent.configPath);
  const current = lstatSync(agent.configPath, { throwIfNoEntry: false });
  for (const other of all) {
    if (other.definition.id === agent.definition.id || other.definition.resolutionError) continue;
    let shared: boolean;
    try {
      shared = agentProfileIdentity(other.configPath) === key;
      if (!shared && current?.isFile() && current.ino !== 0) {
        const file = lstatSync(other.configPath, { throwIfNoEntry: false });
        shared = !!file && file.isFile() && current.dev === file.dev && current.ino === file.ino;
      }
    } catch {
      // An inaccessible unrelated profile should not block other clients.
      continue;
    }
    if (shared) throw new Error(
      `Two Agent targets resolve to the same configuration (${agent.definition.id}, ${other.definition.id}). Check profile paths before sharing.`
    );
  }
}

/** Accept the human spellings people actually type. */
export function normaliseAgentId(input: string): AgentId | "all" | null {
  const key = input.trim().toLowerCase();

  if (key === "all" || key === "*") return "all";

  const aliases: Record<string, AgentId> = {
    "claude-code": "claude-code",
    claude: "claude-code",
    claudecode: "claude-code",
    "claude-code-cli": "claude-code",
    codex: "codex",
    "codex-cli": "codex",
    openai: "codex",
    cursor: "cursor",
    windsurf: "windsurf",
    codeium: "windsurf",
    devin: "devin",
    cline: "cline",
    "roo-code": "roo-code",
    roo: "roo-code",
    roocode: "roo-code",
    continue: "continue",
    kimi: "kimi-code", "kimi-cli": "kimi-code", "kimi-code": "kimi-code",
    workbuddy: "workbuddy", "work-buddy": "workbuddy",
    gemini: "gemini",
    "gemini-cli": "gemini",
    qwen: "qwen-code",
    "qwen-code": "qwen-code",
    kiro: "kiro",
    "kiro-cli": "kiro",
    "kiro-ide": "kiro",
    opencode: "opencode",
    "open-code": "opencode",
    copilot: "copilot",
    "github-copilot": "copilot",
    "claude-desktop": "claude-desktop",
    claudedesktop: "claude-desktop",
    desktop: "claude-desktop",
  };

  return Object.hasOwn(aliases, key) ? aliases[key] : null;
}

/** Create the parent directory of a config file, so a first-time install does not fail. */
export function ensureParentDirectory(filePath: string): void {
  const parent = resolve(filePath, "..");
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
}
