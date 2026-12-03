/**
 * The Memory & Guardrail Protocol block written into AGENTS.md / CLAUDE.md / .cursorrules.
 *
 * WHAT THIS IS FOR. Installing the MCP server gives an agent the tools; it does not tell the
 * agent WHEN to use them. In practice an agent that has `memory_compile_context` available
 * will still answer from its context window, because that is what it was trained to do. The
 * rules file is the only place to say "call this first".
 *
 * IT IS DELIBERATELY SHORT. A 200-line protocol gets skimmed and then ignored; four call
 * sites with a one-line trigger each is something an agent can actually follow. Every line
 * below exists because a longer version was tried and produced worse compliance.
 *
 * THE MARKERS ARE THE POINT. The block is fenced by HTML comments so that re-running
 * `init-rules` REPLACES it instead of appending a second copy. Appending on every run is the
 * obvious implementation and it is the one that quietly ruins a rules file after three runs.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

export const RULES_START = "<!-- cortexdb:protocol:start -->";
export const RULES_END = "<!-- cortexdb:protocol:end -->";

/** Files that agents read as instruction sources, with what each is called. */
export const RULE_FILES: { path: string; label: string }[] = [
  { path: "AGENTS.md", label: "AGENTS.md (Codex, and the cross-tool convention)" },
  { path: "CLAUDE.md", label: "CLAUDE.md (Claude Code)" },
  { path: ".cursorrules", label: ".cursorrules (Cursor legacy format)" },
];

export interface RulesBlockOptions {
  /** The MCP server name the agent will see, so the instructions name the right tools. */
  serverName?: string;
  /** Extra project-specific guidance appended inside the block. */
  extra?: string;
}

/**
 * Render the protocol block.
 *
 * The trigger conditions are the whole content. "Use memory" is advice an agent cannot act
 * on; "before answering a question about past decisions, call memory_compile_context" is a
 * condition it can evaluate.
 */
export function renderRulesBlock(options: RulesBlockOptions = {}): string {
  const server = options.serverName ?? "cortexdb";

  const lines = [
    RULES_START,
    "",
    "## Memory & Guardrail Protocol",
    "",
    `This project has a CortexDB memory server registered as \`${server}\`. Use it; do not`,
    "answer questions about past decisions, configuration or incidents from your context",
    "window alone.",
    "",
    "**1. Read memory before answering.** Call `memory_compile_context` with the user's",
    "question whenever it concerns a prior decision, an earlier fix, a configuration value,",
    "a rename, or \"how do we do X here\". It returns a token-bounded block with the relevant",
    "facts, the superseded versions, and any guardrails. Prefer it over guessing.",
    "",
    "**2. Write memory when a fact is established.** Call `memory_upsert` after the user",
    "states a decision, you verify a configuration, or an incident is resolved. One fact per",
    "call, phrased as a standalone sentence. When a new fact CORRECTS an old one, pass the",
    "old fact's id as `replaces` — do not write both and leave the stale one live.",
    "",
    "**3. Record causation, not similarity.** When one fact caused another (a decision led to",
    "an incident, an incident led to a fix), call `memory_record_causal` with `CAUSED_BY`,",
    "`SUPPORTS`, or `CONSTRAINED_BY`. Edges are what make multi-hop questions answerable.",
    "",
    "**4. Check guardrails before acting.** Call `memory_verify_action` with the exact command",
    "or snippet BEFORE running anything destructive, deploying, migrating, or rewriting",
    "history. If the verdict is `BLOCKED`, do not run it — report the violation instead.",
    "If `enforced` is `false`, no rule could be checked: that is **not** approval.",
    "",
    "**5. Reinforce only what was verified.** Call `memory_reinforce` after a task actually",
    "succeeds. Never reinforce on your own judgement that something probably worked; the",
    "engine cannot tell the difference, and a wrong fact grows harder to correct.",
    "",
    "Do not store secrets, credentials, or personal data. Do not invent fact ids.",
    "",
  ];

  if (options.extra !== undefined && options.extra.trim().length > 0) {
    lines.push(options.extra.trim(), "");
  }

  lines.push(RULES_END);

  return lines.join("\n");
}

export type RulesAction = "created" | "appended" | "replaced" | "unchanged";

export interface RulesResult {
  path: string;
  action: RulesAction;
  /** Bytes before and after, so the summary can show what it did. */
  before: number;
  after: number;
}

/**
 * Insert or replace the block in one file.
 *
 * Three cases, and the middle one is the one that matters:
 *   - no markers and no content  -> write the block
 *   - no markers, existing prose -> APPEND, keeping the user's rules intact
 *   - markers present            -> REPLACE between them, leaving the rest alone
 */
export function applyRulesBlock(
  filePath: string,
  block: string
): RulesResult {
  const existed = existsSync(filePath);
  const original = existed ? readFileSync(filePath, "utf8") : "";
  const before = Buffer.byteLength(original, "utf8");

  if (!existed || original.trim().length === 0) {
    writeAtomic(filePath, `${block}\n`);
    return { path: filePath, action: "created", before, after: Buffer.byteLength(`${block}\n`, "utf8") };
  }

  const startIndex = original.indexOf(RULES_START);
  const endIndex = original.indexOf(RULES_END);

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const head = original.slice(0, startIndex);
    const tail = original.slice(endIndex + RULES_END.length);
    const next = `${head}${block}${tail}`;

    if (next === original) {
      return { path: filePath, action: "unchanged", before, after: before };
    }

    writeAtomic(filePath, next);
    return { path: filePath, action: "replaced", before, after: Buffer.byteLength(next, "utf8") };
  }

  // Markers are half-present: the file was hand-edited. Repair by appending a full block
  // rather than trying to guess which half is authoritative.
  const separator = original.endsWith("\n") ? "\n" : "\n\n";
  const next = `${original}${separator}${block}\n`;
  writeAtomic(filePath, next);

  return { path: filePath, action: "appended", before, after: Buffer.byteLength(next, "utf8") };
}

function writeAtomic(filePath: string, content: string): void {
  const temporary = `${filePath}.cortexdb-tmp-${process.pid}`;
  try {
    writeFileSync(temporary, content, { encoding: "utf8" });
    renameSync(temporary, filePath);
  } catch (error) {
    if (existsSync(temporary)) {
      try {
        unlinkSync(temporary);
      } catch {
        // The original error is the informative one.
      }
    }
    throw error;
  }
}

/** True when the file already contains a protocol block. */
export function hasRulesBlock(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  const content = readFileSync(filePath, "utf8");
  return content.includes(RULES_START);
}
