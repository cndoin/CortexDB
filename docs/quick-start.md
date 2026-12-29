# Run CortexDB 2.1.0

## Open Studio

Install Node.js 22 or newer and npm. Extract the [Studio ZIP](https://github.com/cndoin/CortexDB/releases/download/v2.1.0/CortexDB-Studio-2.1.0.zip) into a writable, permanent folder. First launch installs the locked dependencies and builds the web app. Keep the terminal open. The printed address points to a local browser tab.

| Platform | Sample data | Your libraries |
| --- | --- | --- |
| Windows | Try Demo.cmd | Open Studio.cmd |
| macOS | Try Demo.command | Open Studio.command |
| Any platform, in `runtime` | `npm run demo` | `npm run studio` |

Demo uses port 3334, regular Studio uses 3333. For a busy port use `npm run studio -- --port 3390`. Press Ctrl+C to stop. Run `npm run --silent cli -- --version` in `runtime` to check a portable install. [Studio guide (中文)](studio.zh-CN.md) · [Device migration](device-migration.md)

## Install the CLI

```sh
npm install -g --ignore-scripts https://github.com/cndoin/CortexDB/releases/download/v2.1.0/cndoin-cortexdb-2.1.0.tgz
cortexdb --version
cortexdb studio --manage-agents
```

Choose **Connect locally** with the terminal code. Set per-agent access in Memory network, preview the changes, confirm automatic entries and import any manual fragments. Restart your agents. Use `cortexdb studio` without the manager for a single library. The advanced Inspector remains at `/`. [Group guide (中文)](agent-group-management.zh-CN.md) · [Compatibility](agent-compatibility-checklist.md)

## Build the tagged source

For the REST and MCP examples below, install Git and run the following commands.

```sh
git clone --branch v2.1.0 https://github.com/cndoin/CortexDB.git
cd CortexDB
npm ci --ignore-scripts
npm run build:cli
```

## Try REST

```sh
node dist/cli.js serve --db ./data/memory.db --port 7333
```

The default bind is loopback. From a second terminal, write and search for a fact.

```sh
curl -fsS http://127.0.0.1:7333/health
curl -fsS http://127.0.0.1:7333/v1/write \
  -H 'Content-Type: application/json' \
  -d '{"content":"The billing service uses SQLite."}'
curl -fsS http://127.0.0.1:7333/v1/search \
  -H 'Content-Type: application/json' \
  -d '{"query":"What database does the billing service use?"}'
```

For several teams or projects, use [project-scoped credentials](project-isolation.md).

## Connect an MCP client

Preview the local client configuration changes, then register the same database with your agent.

```sh
node dist/cli.js install --target codex --dry-run --db ./data/memory.db
node dist/cli.js install --target codex --db ./data/memory.db
node dist/cli.js doctor --target codex --db ./data/memory.db
```

Replace `codex` with your actual target. Supported project-only profiles and custom config paths are described in [local operations](local-operations.md#install-in-a-single-project-or-print-a-configuration). If you already created the database in the REST example, run the matching doctor command with `--probe` for read-only local tool discovery. Restart the client and ask it to search CortexDB for the billing database. For a shared network endpoint, use [MCP Streamable HTTP](project-isolation.md#start-the-services).

## Open the Inspector

```sh
node dist/cli.js ui --db ./data/memory.db --port 3333
```

The command prints a local Studio URL. Click **Inspector** in its sidebar or open `http://127.0.0.1:3333/` for the library selected above. You can also launch the installed CLI with `cortexdb ui --db ./data/memory.db --port 3333`. In the **Retrieval** tab, pick two modes and run a query to compare their top results, overlap and executed paths at the same reference time.

The graph opens on a connected memory when available. Select a numbered card to follow its link or choose **Browse memory relationships** to look up a specific ID. With a fresh ZIP demo, try the four links around the project-switching decision. [All Inspector controls](inspector-ux-principles.md)

![Inspect connections and search memories](images/inspector/graph-en.png)

For a database protected by a key file or environment key, pass the same encryption configuration to the Inspector. Use `ui --encrypt` to select the default key file recorded for that database.
