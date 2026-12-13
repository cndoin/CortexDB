"use strict";

const { createHash, randomUUID } = require("node:crypto");
const vscode = require("vscode");

async function pickWorkspace(editor) {
  const folder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
  if (folder) return folder;
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) throw new Error("Open a workspace folder before using CortexDB.");
  if (folders.length === 1) return folders[0];
  return vscode.window.showWorkspaceFolderPick({ placeHolder: "Choose a CortexDB workspace" });
}

function workspaceConnection(folder) {
  const config = vscode.workspace.getConfiguration("cortexdb", folder.uri);
  const endpoint = new URL(config.get("endpoint"));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Configure an HTTPS endpoint or local HTTP endpoint without credentials or query parameters.");
  }
  const base = endpoint.href.replace(/\/+$/, "");
  const tenant = config.get("tenant");
  const project = config.get("project");
  const key = [folder.uri.toString(), base];
  const headers = {};
  if (tenant !== "" || project !== "") {
    if (![tenant, project].every(id => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,62}$/.test(id))) {
      throw new Error("Set both cortexdb.tenant and cortexdb.project to valid IDs.");
    }
    key.push(tenant, project);
    headers["x-cortexdb-tenant"] = tenant;
    headers["x-cortexdb-project"] = project;
    headers["x-cortexdb-require-scope"] = "1";
  }
  const scope = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return { base, headers, secretId: `project-token-${scope}`, topic: config.get("topic") };
}

async function request(context, connection, route, payload, cancellation) {
  const token = await context.secrets.get(connection.secretId);
  if (!token && connection.headers["x-cortexdb-require-scope"]) {
    throw new Error("Set the current workspace token with CortexDB: Set Project Token.");
  }
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetch(connection.base + route, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([cancellation, deadline]),
    headers: {
      ...connection.headers,
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (response.status === 401) throw new Error("Set the current workspace token with CortexDB: Set Project Token.");
  if (response.status === 403) throw new Error("The current project token does not grant this operation.");
  if (!response.ok) throw new Error(`CortexDB returned HTTP ${response.status}.`);
  const body = await response.json();
  if (!body || typeof body.result !== "object" || body.result === null) {
    throw new Error("The endpoint did not return a CortexDB result.");
  }
  return body.result;
}

async function withProgress(title, work) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true },
    async (_progress, signal) => {
      const abort = new AbortController();
      const cancel = signal.onCancellationRequested(() => abort.abort());
      if (signal.isCancellationRequested) abort.abort();
      try {
        return await work(abort.signal);
      } catch (error) {
        if (!abort.signal.aborted) throw error;
        return undefined;
      } finally {
        cancel.dispose();
      }
    });
}

function activate(context, dialogs = vscode.window) {
  const command = (name, action) => vscode.commands.registerCommand(name, async () => {
    if (!vscode.workspace.isTrusted) return;
    const editor = vscode.window.activeTextEditor;
    try {
      const folder = await pickWorkspace(editor);
      if (folder) await action(workspaceConnection(folder), folder, editor);
    } catch (error) {
      await dialogs.showErrorMessage(`CortexDB · ${error instanceof Error ? error.message : "Request failed."}`);
    }
  });

  context.subscriptions.push(
    command("cortexdb.setToken", async (connection, folder) => {
      const token = await dialogs.showInputBox({
        title: `CortexDB token for ${folder.name}`,
        prompt: `Endpoint ${connection.base}. Leave empty to clear the saved token.`,
        password: true,
        ignoreFocusOut: true,
        validateInput: (input) => input.trim() && !/^[A-Za-z0-9._~+\/=-]{1,2048}$/.test(input.trim())
          ? "Enter a bearer token without spaces." : undefined,
      });
      if (token === undefined) return;
      if (token.trim()) await context.secrets.store(connection.secretId, token.trim());
      else await context.secrets.delete(connection.secretId);
      await dialogs.showInformationMessage(token.trim() ? "CortexDB project token saved." : "CortexDB project token cleared.");
    }),

    command("cortexdb.search", async (connection, folder) => {
      const query = await dialogs.showInputBox({
        title: `Search memory in ${folder.name}`,
        placeHolder: "Find a project decision or fact",
        validateInput: (input) => input.length > 4096 ? "Limit the query to 4,096 characters." : undefined,
      });
      if (!query?.trim()) return;
      const result = await withProgress("Searching CortexDB", (signal) =>
        request(context, connection, "/v1/search", { query: query.trim(), top_k: 25 }, signal),
      );
      if (!result) return;
      const ranked = Array.isArray(result.ranked) ? result.ranked : [];
      if (!ranked.length) {
        await dialogs.showInformationMessage("CortexDB found no memories.");
        return;
      }
      const chosen = await dialogs.showQuickPick(ranked.map((hit) => ({
        label: String(hit.content ?? hit.id).replace(/\s+/g, " ").slice(0, 120),
        description: String(hit.id),
        detail: String(hit.via ?? ""),
        hit,
      })), { placeHolder: "Select a memory to view its text and history", matchOnDescription: true, matchOnDetail: true });
      if (!chosen) return;
      const history = await withProgress("Loading CortexDB history", (signal) =>
        request(context, connection, "/v1/history", { id: chosen.hit.id }, signal),
      );
      if (!history) return;
      const document = await vscode.workspace.openTextDocument({
        language: "json",
        content: JSON.stringify({ memory: chosen.hit, history }, null, 2),
      });
      await vscode.window.showTextDocument(document, { preview: true });
    }),

    command("cortexdb.saveSelection", async (connection, folder, editor) => {
      if (!editor || editor.selection.isEmpty ||
          vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.toString() !== folder.uri.toString()) {
        throw new Error("Select text in a file in this workspace.");
      }
      const content = editor.document.getText(editor.selection).trim();
      if (!content || content.length > 16000) throw new Error("Select between 1 and 16,000 characters of text.");
      const result = await withProgress(`Saving memory to ${folder.name}`, (signal) =>
        request(context, connection, "/v1/write", { content, topic: connection.topic, request_id: randomUUID() }, signal),
      );
      if (result) await dialogs.showInformationMessage("CortexDB saved the selection to project memory.");
    }),
  );
}

module.exports = { activate };
