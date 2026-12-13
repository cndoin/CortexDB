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
import { join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";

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
  | "claude-desktop";

export type ConfigFormat = "json" | "toml";

export interface AgentDefinition {
  id: AgentId;
  /** Human name for the summary table. */
  label: string;
  format: ConfigFormat;
  /** Write explicit stdio transport and the default tool set for native Copilot. */
  nativeCopilot?: boolean;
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


export function agentDefinitions(): AgentDefinition[] {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      format: "json",
      candidates: [join(homedir(), ".claude.json")],
      hint: "Run `claude` once to create ~/.claude.json, or pass --create to write it now.",
    },
    {
      id: "codex",
      label: "OpenAI Codex CLI",
      format: "toml",
      candidates: [join(homedir(), ".codex", "config.toml")],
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
      candidates: [
        join(homedir(), ".cline", "data", "settings", "cline_mcp_settings.json"),
        ...editorExtensionCandidates("saoudrizwan.claude-dev", "cline_mcp_settings.json"),
      ],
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
      id: "claude-desktop",
      label: "Claude Desktop",
      format: "json",
      candidates: claudeDesktopCandidates(),
      hint: "Install Claude Desktop and launch it once, or pass --create.",
    },
  ];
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
  for (let index = 0; index < definition.candidates.length; index++) {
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
    copilot: "copilot",
    "github-copilot": "copilot",
    "claude-desktop": "claude-desktop",
    claudedesktop: "claude-desktop",
    desktop: "claude-desktop",
  };

  return aliases[key] ?? null;
}

/** Create the parent directory of a config file, so a first-time install does not fail. */
export function ensureParentDirectory(filePath: string): void {
  const parent = resolve(filePath, "..");
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
}
