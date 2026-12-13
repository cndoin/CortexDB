# CortexDB for VS Code

Search a project’s memory, inspect a matching fact’s history, or save a selection using the Command Palette. The extension runs in trusted workspaces and connects to CortexDB’s REST server.

1. Start the CortexDB service with `cortexdb serve --port 7333`.
2. Set `cortexdb.endpoint` in workspace settings when the server uses a different address. Use HTTPS for remote servers.
3. Run **CortexDB: Set Project Token** when the server requires authentication. VS Code stores the token in SecretStorage for this workspace and endpoint.
4. Run **CortexDB: Search Project Memory** or select text and run **CortexDB: Save Selection to Project Memory**. A reader token can search and view history. Saving requires a writer or admin token.

For multiple projects, configure CortexDB’s tenant service and use a distinct project token in each workspace. Saving sends the selected text and the configured topic to the service.

## Install a development build

From this directory, run `npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies`. In VS Code, choose **Extensions: Install from VSIX** and select the generated file. [VS Code extension packaging](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)

To pin a grant, set both `cortexdb.tenant` and `cortexdb.project` before saving the token.
Switching either ID selects a separate SecretStorage entry. Upgrade the service before enabling this option, as older servers may ignore scope headers.
