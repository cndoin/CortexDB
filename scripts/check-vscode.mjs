// Run after build:cli. VS Code owns the extension host, editor, commands and SecretStorage.
// Only dialog choices are scripted, in a disposable copy of the extension.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cortex-editor-"));
const project = join(root, "project");
const extension = join(root, "extension");
const config = join(root, "tenancy.json");
const token = randomBytes(32).toString("base64url");
mkdirSync(join(project, ".vscode"), { recursive: true });
writeFileSync(
  config,
  JSON.stringify({
    root: "./stores",
    auditLog: "./audit.jsonl",
    projects: [
      {
        tenant: "north",
        project: "search",
        tokens: [
          {
            role: "writer",
            sha256: createHash("sha256").update(token).digest("hex"),
          },
        ],
      },
    ],
  }),
);
const server = spawn(
  process.execPath,
  ["dist/cli.js", "serve", "--port", "0"],
  {
    env: { ...process.env, CORTEXDB_TENANCY_FILE: config },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
const closed = once(server, "close");
try {
  const endpoint = await new Promise((accept, reject) => {
    const timer = setTimeout(
      () => reject(new Error("REST startup timeout")),
      15000,
    );
    let output = "";
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (url) {
        clearTimeout(timer);
        accept(url[0]);
      }
    });
  });
  writeFileSync(
    join(project, ".vscode", "settings.json"),
    JSON.stringify({
      "cortexdb.endpoint": endpoint,
      "cortexdb.tenant": "north",
      "cortexdb.project": "search",
    }),
  );
  writeFileSync(join(project, "sample.txt"), "Quartz lighthouse stores amber.");
  cpSync("editors/vscode", extension, { recursive: true });
  const manifest = join(extension, "package.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifest)),
      main: "./driver.cjs",
    }),
  );
  writeFileSync(
    join(extension, "driver.cjs"),
    `
    exports.activate = context => require("./extension.cjs").activate(context,{
      showInputBox: async options => options.password ? ${JSON.stringify(token)} : "quartz lighthouse",
      showInformationMessage: async message => { if (message.includes("no memories")) throw new Error(message); },
      showErrorMessage: async message => { throw new Error(message); },
      showQuickPick: async choices => choices[0]
    });
  `,
  );
  const test = join(extension, "test.cjs");
  const proof = join(root, "passed");
  writeFileSync(
    test,
    `
    const vscode = require("vscode");
    const assert = require("node:assert/strict");
    exports.run = async () => {
      assert.ok(vscode.workspace.isTrusted, "untrusted test workspace");
      const folder = vscode.workspace.workspaceFolders[0];
      const editor = await vscode.window.showTextDocument(vscode.Uri.joinPath(folder.uri,"sample.txt"));
      editor.selection = new vscode.Selection(0,0,0,editor.document.getText().length);
      const run = name => vscode.commands.executeCommand("cortexdb." + name);
      await run("setToken");
      await run("saveSelection");
      await run("search");
      const data = JSON.parse(vscode.window.activeTextEditor.document.getText());
      assert.equal(data.memory.content,"Quartz lighthouse stores amber.");
      assert.ok(data.history && Object.keys(data.history).length);
      const settings = vscode.workspace.getConfiguration("cortexdb",folder.uri);
      await settings.update("project","other",vscode.ConfigurationTarget.Workspace);
      await assert.rejects(run("search"),/Set Project Token/);
      await run("setToken");
      await assert.rejects(run("search"),/does not grant/);
      require("node:fs").writeFileSync(${JSON.stringify(proof)},"passed");
    };
  `,
  );
  const args = [
    "--user-data-dir=" + join(root, "profile"),
    "--extensions-dir=" + join(root, "extensions"),
    "--disable-extensions",
    "--disable-workspace-trust", // Only in this isolated profile with a generated workspace.
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-telemetry",
    "--extensionDevelopmentPath=" + extension,
    "--extensionTestsPath=" + test,
    project,
  ];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable =
    process.argv[2] ||
    (process.platform === "win32"
      ? join(
          process.env.LOCALAPPDATA,
          "Programs",
          "Microsoft VS Code",
          "Code.exe",
        )
      : "code");
  const app = spawn(executable, args, {
    env,
    stdio: "inherit",
    timeout: 90000,
  });
  const [code] = await once(app, "close");
  if (code !== 0 || readFileSync(proof, "utf8") !== "passed")
    throw new Error("Extension test failed: " + code);
  console.log("VS Code project save, search, history and grant checks passed");
} finally {
  server.kill();
  await closed;
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 300,
  });
}
