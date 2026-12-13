import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectActor } from "../mcp/project-audit.js";
import { parseTenancy, projectIdentifier, tenancyText } from "../mcp/tenancy.js";

function privateDirectory(directory: string) {
  // Never repurpose a directory or change permissions on an existing deployment.
  mkdirSync(directory, { mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(directory, 0o700);
    return;
  }
  // Windows ignores the POSIX mode. Protect the empty directory before generating any tokens.
  const script = `
    $ErrorActionPreference = 'Stop'
    $path = $env:CORTEXDB_NEW_DIRECTORY
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    [System.IO.Directory]::SetAccessControl($path, $acl)
    $check = [System.IO.Directory]::GetAccessControl($path)
    $rules = $check.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    if (!$check.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value) {
      throw 'Could not verify the private directory ACL'
    }
  `;
  execFileSync(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true, env: { ...process.env, CORTEXDB_NEW_DIRECTORY: directory } });
}

export function initializeProject(directory: string, tenant: string, project: string, review: boolean, systemd: boolean) {
  if (!directory.trim() || !projectIdentifier.test(tenant) || !projectIdentifier.test(project)) {
    throw new Error("Provide a new directory and valid tenant and project identifiers");
  }
  if (systemd && process.platform !== "linux") throw new Error("--systemd requires Linux");
  const root = resolve(directory);
  privateDirectory(root);
  const write = (name: string, text: string) => writeFileSync(join(root, name), text + "\n", {
    mode: 0o600, flag: "wx", flush: true,
  });
  write(".gitignore", "*");
  const tokens = ["reader", "writer", "admin"].map(role => {
    const token = randomBytes(32).toString("base64url");
    write(role + ".token", token);
    return { role, sha256: createHash("sha256").update(token).digest("hex") };
  });
  const state = systemd ? "/var/lib/cortexdb/" : "./";
  write("tenancy.json", JSON.stringify({
    root: state + "projects", auditLog: state + "audit.jsonl",
    projects: [{ tenant, project, requireReview: review, tokens }],
  }, null, 2));
  return join(root, "tenancy.json");
}

type RoleToken = { role: string; sha256: string };
type TokenProject = { tenant: string; project: string; tokens: RoleToken[] };

export function manageProjectToken(args: string[], flags: Map<string, string | true>) {
  const [action] = args;
  const directory = flags.get("dir");
  const tenant = flags.get("tenant");
  const project = flags.get("project");
  const role = flags.get("role");
  const actor = flags.get("actor");
  const allowed = ["dir", "tenant", "project"];
  if (action === "issue") allowed.push("role");
  if (action === "rotate" || action === "revoke") allowed.push("actor");
  if (args.length !== 1 || !["list", "issue", "rotate", "revoke"].includes(action) ||
      [...flags.keys()].some(key => !allowed.includes(key)) ||
      typeof directory !== "string" || !directory.trim() || typeof tenant !== "string" || typeof project !== "string" ||
      (action === "issue" && (typeof role !== "string" || !["reader", "writer", "admin"].includes(role))) ||
      (allowed.includes("actor") && (typeof actor !== "string" || !/^[0-9a-f]{12}$/.test(actor)))) {
    throw new Error("usage: cortexdb project-token list|issue|rotate|revoke --dir <private-directory> --tenant <tenant> --project <project> [--role <role> | --actor <12 hex digits>]");
  }
  const root = resolve(directory);
  const file = join(root, "tenancy.json");
  const info = lstatSync(root);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
    throw new Error("Expected a private project directory");
  }
  const lock = join(root, ".token-update.lock");
  const update = action !== "list";
  if (update) mkdirSync(lock, { mode: 0o700 });
  try {
    const original = tenancyText(file);
    parseTenancy(file, original);
    const config = JSON.parse(original) as { projects: TokenProject[] };
    const selected = config.projects.find(item => item.tenant === tenant && item.project === project);
    if (!selected) throw new Error("Unknown tenant or project");
    const tokens = selected.tokens;
    const label = (token: RoleToken) => projectActor(token.sha256).slice(0, 12);
    if (!update) return tokens.map(token => ({ actor: label(token), role: token.role }));
    const matches = tokens.filter(token => label(token) === actor);
    if (action !== "issue" && matches.length !== 1) throw new Error("Expected exactly one matching actor in this project");
    const current = matches[0];
    let issued: { actor: string; role: string; file: string } | undefined;
    let secret: string | undefined;
    if (action === "revoke") {
      if (tokens.length === 1) throw new Error("Issue another credential before revoking the final project token");
      tokens.splice(tokens.indexOf(current), 1);
    } else {
      secret = randomBytes(32).toString("base64url");
      const token = { role: current?.role ?? String(role), sha256: createHash("sha256").update(secret).digest("hex") };
      if (current) current.sha256 = token.sha256;
      else tokens.push(token);
      const id = label(token);
      issued = { role: token.role, actor: id, file: join(root, id, token.role + ".token") };
    }
    const next = JSON.stringify(config, null, 2) + "\n";
    if (Buffer.byteLength(next) > 4 * 1024 * 1024) throw new Error("Tenancy file exceeds 4 MiB");
    parseTenancy(file, next);
    const staged = join(lock, "tenancy.json");
    writeFileSync(staged, next, { mode: 0o600, flag: "wx", flush: true });
    try {
      if (issued && secret) {
        const out = join(root, issued.actor);
        privateDirectory(out);
        writeFileSync(join(out, ".gitignore"), "*\n", { mode: 0o600, flag: "wx" });
        writeFileSync(issued.file, secret + "\n", { mode: 0o600, flag: "wx", flush: true });
      }
      if (tenancyText(file) !== original) throw new Error("Configuration changed during token update");
      renameSync(staged, file);
    } catch (error) {
      unlinkSync(staged);
      throw error;
    }
    return { action, ...(actor && { retired: actor }), issued };
  } finally {
    if (update) rmdirSync(lock);
  }
}
