# Run the CortexDB 2.0 preview

Use Node.js 22 or later and Git. These commands build the development branch.

```sh
git clone --branch next/cortexdb-v2 https://github.com/cndoin/CortexDB.git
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

Open the loopback address printed by the command to inspect retrieval, context, timeline and commit history. In the **Retrieval** tab, pick two modes and run a query to compare their top results, overlap and executed paths at the same reference time.

For a database protected by a key file or environment key, pass the same encryption configuration to the Inspector. Use `ui --encrypt` to select the default key file recorded for that database.
