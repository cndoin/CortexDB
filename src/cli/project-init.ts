import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectIdentifier } from "../mcp/tenancy.js";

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
