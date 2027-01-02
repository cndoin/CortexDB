# Named Agent memory group exports

[Studio 2.2.0](studio.zh-CN.md) · [Release checks](experiments/release-2.2.0.zh-CN.md) · [Device migration](device-migration.md)

A named group registration is **additive**: its MCP server name is `cortexdb-group-<slug>`, separate from the private `cortexdb` server and from every other group. The slug must be a portable 1–17-character lowercase ASCII letter/digit/hyphen name; no underscore, path separators or reserved Windows device names.

The group exporter prints a fragment, not a complete replacement for the customer's configuration. Merge only the named entry and keep other entries, settings and permissions. An identical repeat export is deterministic. Do not re-add the same named registration twice; replace that exact entry when intentionally updating it. Restart the corresponding local MCP hosts to change their effective connections.

## 2.2.0 checks on Windows x64

| Client tested | What ran | Remaining check |
| --- | --- | --- |
| Codex App Server 0.180.0-alpha.5.1 | Native MCP calls across restarts, private and group separation, role change and removal | Signed-in model use |
| DeepSeek Harness 0.3.0-rc.5 | Installed desktop plugin in its Electron runtime, private library and two separate group servers | Interactive desktop and model use |
| MiniMax Code 0.9.4 | Native project approval, configured state and revocation. Independent MCP client wrote and read back through the exported launcher after restart | The native agent requested login before executing tools |

Use [the local validation record](experiments/release-2.2.0.zh-CN.md) for exact scope. Other version numbers below belong to earlier test runs.

## Existing and additional export shapes

Studio 2.2.0 has 33 choices for named spaces, including one generic MCP JSON shape. Fifteen offer automatic configuration and eighteen use manual export. [Studio setup, sources and paths (中文)](studio.zh-CN.md).

| Target | Destination in client configuration | Operation |
| --- | --- | --- |
| `workbuddy`, `kimi-code` | JSON `mcpServers` | Automatic user-profile registration. Keep unrelated entries. |
| `minimax-code` | Project `.mcp.json`, `mcpServers` | Manual merge. Check other clients that read this file. |
| `pi` | `mcpServers` via pi-mcp-adapter | Install the adapter before merging. |
| `zcode` | `mcp.servers` | Manual CLI configuration. |
| `antigravity`, `codebuddy`, `qoder`, `mcp-json` | JSON `mcpServers` | Manual merge in the client or project selected by the user. |
| `codex` | TOML `mcp_servers.cortexdb-group-<slug>` | Merge named tables only. |
| `claude-code`, `claude-desktop`, `cursor`, `windsurf`, `devin`, `roo-code`, `gemini`, `qwen-code`, `kiro` | JSON `mcpServers` | Merge one named server. Confirm actual client scope. |
| `cline` | JSON `mcpServers`, nested stdio `transport` | Preserve Cline's native transport fields. |
| `copilot` | Native Copilot JSON `mcpServers`, with `type` and tool selection | Not the VS Code editor-managed `servers` schema. |
| `continue` | JSON `mcpServers` under `.continue/mcpServers/` | Save to a separate file named `cortexdb-group-<slug>.json`. Never replace the private `cortexdb.json`. |
| `continue-cli` | `mcpServers` list with `name` and `type` | Merge by `name`, not by replacing the list. |
| `opencode` | V2 `mcp.servers`, local type, command array and environment | Do not mix V1/V2. |
| `opencode-v1` | V1 `mcp` keyed map | Legacy shape, manual export. |
| `openclaw` | `mcp.servers` | Merge named local stdio entry. |
| `hermes` | YAML `mcp_servers` map | JSON fragment is YAML-compatible; merge the named entry. |
| `langchain` | MCP adapter keyed object | Pass only to the local, trusted stdio adapter. |
| `deepseek-harness` (alias `dsh`) | Cordis patch-list `insert` row with ID `memory-cortexdb-group-<slug>` | One standalone overlay per group; use an absolute compiled Node launcher. Re-export to the same stable file or replace the existing named row. Pass each overlay argument exactly once; native insert patches append, even if IDs match. Never overwrite existing DSH profile or approvals. |
| **`zed`** | Settings `context_servers` map | New manual export; review AI profile tool selection and forwarding to external ACP agents. |
| **`amp`** | Local `amp.mcpServers` map | New manual export; local executor only. An Amp orb does not read your local host settings. |
| **`lm-studio`** | App `mcp.json`, `mcpServers` map | New manual export. Use Program → Install → Edit mcp.json, merge one entry. |
| **`vscode`** | Editor-managed `mcp.json`, `servers` map with stdio type | New **compatibility-only manual** export. Current native Copilot harness uses the existing `copilot` target; VS Code Local/editor-managed configuration is deprecated and scheduled for removal of the Local harness in February 2027. Forwarding may be eligible but is not guaranteed. |

No export is proof that the native host has actually accepted, approved or used a tool in a model conversation. A generic workspace config can be discovered by multiple clients: use only if all intended readers should see that memory. Do not enable automatic approvals to test MCP.

## Primary documentation reviewed

Reviewed 2026-12-29. These are official product documentation, not third-party examples:

- [DeepSeek Harness patch bundles and ID override behavior](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/publish): non-insert override patches target an earlier row by ID. Generated insert rows include complete stdio configuration and disable template expansion; repeated insert overlays are **not** automatically merged. Official installed 0.4.0-rc.1 source validates `serverName` against a 32-character limit, so the common group slug is capped at 17 after the 15-character prefix.
- [Continue MCP configuration](https://docs.continue.dev/customize/deep-dives/mcp): imports JSON-compatible server definition files from the plural `.continue/mcpServers/` directory.
- [OpenClaw local stdio configuration](https://docs.openclaw.ai/cli/mcp/transports): named map under `mcp.servers`.
- [Zed MCP configuration](https://zed.dev/docs/ai/mcp): local context server entries take command, argument array and environment. External ACP agents may receive configured servers through the host, so don't assume a Zed-only privacy boundary.
- [Amp local MCP configuration](https://ampcode.com/docs/customize/mcp): local servers live under `amp.mcpServers`, with distinct settings and precedence for workspace/user/CLI. This is not Amp remote definitions or cloud orb configuration.
- [LM Studio MCP configuration](https://lmstudio.ai/docs/app/mcp): supports local/remote MCP and follows Cursor's JSON notation.
- [VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration): native Copilot and editor-managed legacy schemas are distinct; editor-managed stdio has `type`, `command`, `args`, `env`. The document marks Local harness deprecation and its February 2027 removal plan.
- [JetBrains AI Assistant MCP setup](https://www.jetbrains.com/help/ai-assistant/mcp.html): named `mcpServers` examples found, but env mapping import behavior was not established in the reviewed instructions. **Candidate only**, not supported or counted in this export matrix.

## Verification boundaries

- Intel macOS native compatibility: CortexDB uses exact scoped retrieval instead of the currently unsafe optional USearch HNSW binding; local neural embeddings are unavailable with the locked ONNX Runtime. Local exact tokenizer, default lexical retrieval and Agent groups do not require ONNX. See [local operations](local-operations.md#select-a-local-embedding-model).
- December 29 baseline unit shape matrix covered 24 targets, each checked against POSIX and Windows-style Unicode paths with spaces/backslashes. TOML/JSON parsing reconstructs the launcher; named entries preserve private and other group entries.
- Protocol fixture: local MCP SDK launches separate processes from the actual exported configuration. Shared clients retrieve the same synthetic result, independent group clients cannot retrieve it. No real accounts or third-party model invocation.
- Native Codex CLI 0.172.0-alpha.2: disposable profile with one private registration and two named groups; native `mcp list --json` and individual `mcp get --json` returned three distinct exact names and database paths including Unicode/space paths. Native App Server opened all three MCP registrations, discovered eight core tools per registration (24 total), performed seven actual tool invocations across two independent App Server processes, and verified that alpha-only synthetic memory remained isolated from beta/private and persisted after restart. Configuration unchanged; loopback provider guard saw zero requests.
- Native Claude Code 2.1.358: real `mcp get` resolved one private and two group registrations in User scope. All three were Not checked in an untrusted synthetic directory, with no databases created. After trusting only two isolated fixture directories inside a disposable profile, both native `mcp list` processes showed all three Connected; 3/3 database checks passed. Existing default profile sentinel and registration contents remained unchanged. Loopback provider requests: zero. Native model-facing tool calls were not exercised by this registration/connection fixture.
- Native DeepSeek Harness 0.4.0-rc.1: actual compiled CLI exported private + two groups; native `--dump-config` and patch composition produced three unique rows. Native Cordis MCP client/registry discovered 24 core tools across three namespaces; writing a synthetic alpha fact reached alpha only, not beta or private. Re-export to the same file was byte-identical; existing profile sentinel unchanged. Replaying the same insert overlay as an additional argument was observed to produce duplicates, so that usage is explicitly unsupported.
- Native Gemini CLI 0.74.1 and Qwen Code 0.34.0, exact installed candidate `acabc72`: each exposed private + two named registrations in two disposable workspaces (six connected per client), physically created three distinct databases, passed 3/3 integrity, preserved profile and registration contents; no actual model turn. Gemini untrusted fixture disabled all three and created zero databases before trusting test-only directories.
- Native OpenCode V2 2.6.7, same exact install: two synthetic locations each showed three connected servers through its long-lived local native MCP registry; separate databases passed 3/3 integrity. A cold one-shot `mcp list` can be empty even for its own native-created configuration; warm native registry polling confirmed all connected. No model turn.
- Native Hermes Agent 0.19.0 on remote Linux: standard MCP registry discovered eight tools and completed nine calls; this is ordinary/core integration, not native named-group confirmation.
- [Sanitized native Qwen/Gemini/OpenCode fixture evidence](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175785958) and [exact CI](https://github.com/cndoin/CortexDB/actions/runs/52456986484).
- Zed/Amp/LM Studio/VS Code: official-schema export and local protocol tests only. Native host GUI, actual client parsing and signed-in end-to-end usage remain untested. Windows path fixture tests do not constitute Windows process execution.

Automatic named groups modify explicitly selected user-level configurations, not a working-directory-dependent access policy (Continue manual export is workspace-local). Choosing the correct tool namespace is the user/Agent’s responsibility. Native connection evidence does not prove authenticated model auto-routing. The same-user operating system boundary still matters: client registration isolation is not a sandbox against arbitrary local filesystem access. A group exit cannot undo memory already delivered into another agent's context. Never use group export to publish private data, modify approvals or delete databases.

Optional native DSH replay (not included in ordinary CI; needs a separately installed trusted DSH package):

```sh
npm run build:cli
node scripts/check-native-dsh-groups.mjs /absolute/path/to/@deepseek-ai/dsh/lib/bin.js
```

This script uses isolated temporary home/profile paths, real local stdio hosts and synthetic memory. It does not download DSH, read the user's profile, auto-approve tools, call a model, or publish a Release. It cleans up temporary databases and profile files after the test.


Optional native Codex replay (not in ordinary CI; a trusted installed Codex CLI is required):

```sh
npm run build:cli
node scripts/check-native-codex-groups.mjs /absolute/path/to/codex
```

The script configures a temporary profile with a keyless loopback provider that counts and rejects any attempted model requests; it uses the native App Server MCP discovery/call methods without starting a model turn.


Optional native Claude Code replay (not in ordinary CI; requires trusted installed native executable):

```sh
npm run build:cli
node scripts/check-native-claude-groups.mjs /absolute/path/to/claude
```

A synthetic untrusted folder is checked first, then two test-only directories inside the disposable profile are trusted. No real folder trust, account, token or model is used.
