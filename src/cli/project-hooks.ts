import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backupPathFor } from "./config-writer.js";

type Target = "codex" | "claude";
type Config = Record<string, unknown>;
function object(value: unknown): value is Config {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type Scope = Partial<Record<"project" | "principal" | "environment", string>>;

export function projectHooks(
  target: Target,
  database: string,
  guard = false,
  scope: Scope = {},
) {
  const bindings: string[] = [];
  for (const field of ["project", "principal", "environment"] as const) {
    const value = scope[field];
    if (value === undefined) continue;
    if (!guard || !/^[a-zA-Z0-9_.:-]{1,80}$/.test(value))
      throw new Error("Use --guard and a valid " + field + " identifier");
    bindings.push("--" + field, value);
  }
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const quote = (arg: string) => {
    const path = process.platform === "win32" ? arg.replaceAll("\\", "/") : arg;
    if (/[\r\n]/.test(path))
      throw new Error("Unsupported newline in hook path");
    if (target === "claude") return "'" + path.replaceAll("'", "'\\''") + "'";
    if (/[$%`"\\!]/.test(path))
      throw new Error(
        "Unsupported shell expansion character in Codex hook path",
      );
    return '"' + path + '"';
  };
  const handler = (op: string) => ({
    type: "command",
    timeout: 10,
    command: [
      target === "claude" ? quote(process.execPath) : "node",
      quote(cli),
      op,
      "--db",
      quote(resolve(database)),
      ...(op === "hook-guard" ? bindings : []),
    ].join(" "),
  });
  return {
    UserPromptSubmit: [{ hooks: [handler("hook-context")] }],
    ...(guard && {
      PreToolUse: [
        { matcher: "Bash|PowerShell", hooks: [handler("hook-guard")] },
      ],
    }),
  };
}

export function configureHooks(
  root: string,
  agent: string,
  db: string,
  options: {
    scope?: Scope;
    guard: boolean;
    remove: boolean;
    apply: boolean;
  },
) {
  if (agent !== "codex" && agent !== "claude")
    throw new Error("Use --agent codex or --agent claude");
  if (!db.trim()) throw new Error("Provide the project database with --db");
  const folder = join(root, "." + agent);
  const path = join(folder, agent === "codex" ? "hooks.json" : "settings.json");
  const parent = lstatSync(folder, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory())
    throw new Error("Expected a real client directory");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)) {
    throw new Error("Expected an unlinked client JSON file under 1 MiB");
  }
  const raw = stat ? readFileSync(path, "utf8") : "{}";
  const config: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!object(config)) throw new Error("Expected JSON settings object");
  const hooks = config.hooks === undefined ? {} : config.hooks;
  if (!object(hooks)) throw new Error("Expected JSON hooks object");
  const proposed = projectHooks(
    agent,
    resolve(root, db),
    options.guard,
    options.scope,
  );
  const changed: string[] = [];
  for (const [event, [group]] of Object.entries(proposed)) {
    const groups = hooks[event] === undefined ? [] : hooks[event];
    if (
      !Array.isArray(groups) ||
      groups.some((g) => !object(g) || !Array.isArray(g.hooks))
    ) {
      throw new Error("Malformed hook groups for " + event);
    }
    const index = groups.findIndex((item) => isDeepStrictEqual(item, group));
    if (options.remove) {
      if (index < 0) continue;
      groups.splice(index, 1);
    } else {
      if (index >= 0) continue;
      const op = event === "UserPromptSubmit" ? "hook-context" : "hook-guard";
      if (
        groups.some((g) =>
          g.hooks.some(
            (h: unknown) =>
              object(h) &&
              typeof h.command === "string" &&
              h.command.includes(op),
          ),
        )
      ) {
        throw new Error(
          "Review the existing " +
            op +
            " hook before changing its configuration",
        );
      }
      groups.push(group);
    }
    if (groups.length) hooks[event] = groups;
    else delete hooks[event];
    changed.push(event);
  }
  config.hooks = hooks;
  let backup: string | undefined;
  if (changed.length && options.apply) {
    mkdirSync(folder, { recursive: true });
    if (stat) {
      backup = backupPathFor(path);
      writeFileSync(backup, raw, { flag: "wx", mode: 0o600 });
    }
    const tmp = path + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    try {
      if (stat ? readFileSync(path, "utf8") !== raw : existsSync(path))
        throw new Error("Settings changed. Review again.");
      renameSync(tmp, path);
    } catch (error) {
      unlinkSync(tmp);
      throw error;
    }
  }
  return {
    path,
    proposed,
    changed,
    remove: options.remove,
    applied: !!changed.length && options.apply,
    backup,
  };
}
