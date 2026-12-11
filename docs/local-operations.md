# Local capture and consolidation

## Capture document changes

```sh
cortexdb capture-watch ./docs ./runtime-logs
cortexdb capture-watch ./docs --once --state ./docs-capture.sqlite
cortexdb capture-file ./report.pdf ./decisions.docx
cortexdb capture-tests ./results/junit.xml
```

The first scan emits a JSON Lines record with source paths, skipped paths and extracted candidates. Later records reflect changed files or confirmed removals. The command uses filesystem notifications and rescans every 30 seconds to catch missed events. Adjust the interval with `--interval-ms` and the per-scan file limit with `--max-files`. Use `--state <file>` to resume across restarts, including with `--once`. Reuse the same input roots and state file to report files added, edited, or deleted while the watcher was stopped. Without `--state`, each run begins with a fresh scan.

Text documents use the existing candidate extractor and redaction. For `.log` files, capture groups repeated `ERROR`, `FATAL` and `CRITICAL` lines, records the first line and reports the count in that file snapshot. The result describes an observation. Review candidates and supply supporting evidence before promoting them through `memory_manage`. The optional SQLite checkpoint stores file paths and fingerprints. It advances after each JSONL record is written to stdout, so a crash before the checkpoint commits can replay the last record. Deduplicate downstream if needed. Use a separate state file for each watcher. Keep redirected JSONL output outside the watched directories to avoid feeding its own output back into capture.

`capture-file` is the local batch command for PDF and DOCX as well as plain text. PDF capture requires Node.js 22.13 or later in the 22.x series, or Node.js 24 and later. The parsers run in workers with a time limit and extract text without rendering HTML or loading remote resources. The binary-document cap is 10 MiB per file and the PDF page cap is 250. Scanned PDFs need OCR before capture. The watcher handles text formats, and regular REST/MCP document import uses the existing text parser.

`capture-tests` reads UTF-8 JUnit XML reports and counts passed, failed, error and skipped test cases. It emits low-confidence candidates for the report totals and up to 100 distinct failing or errored cases. Candidate text includes redacted test names. Stack traces and test output are excluded. Each candidate points to its source report, with a line number for a failing case, and remains available for review before promotion. The command accepts up to 50 reports of 4 MiB each and reports invalid input separately. If none are readable, it exits with status 1.

## Consolidate project memories

```sh
cortexdb db-consolidate --db ./memory.db --policy 'archive-idle:2592000000'
cortexdb db-consolidate --db ./memory.db --policy 'archive-idle:2592000000' --interval-ms 3600000 --archive
```

The first command previews duplicate groups and retention decisions. The second evaluates the policy at startup and hourly, and applies archive decisions for expired memories. Guardrails and constraints are excluded. Duplicate facts remain available for review. Erasure is always a recommendation in consolidation and requires a separate explicit operation. You can restore an archived fact with `memory_manage`, `op=archive`, `archived=false` and its ID.

## Protect an existing vector cache

```sh
cortexdb db-seal-vectors --db ./memory.db
```

Use the database's existing `CORTEXDB_KEY_FILE` or `CORTEXDB_ENCRYPTION_KEY` if it already has encrypted data. The command reports the protected vector count. A normal writable startup with encryption configured performs the same upgrade once. Stop other connections before upgrading so CortexDB can rebuild SQLite pages and truncate the WAL. If a live reader blocks cleanup, close it and reopen with the same key to resume.

The operation protects cached vector bytes in the active SQLite database. Model names, dimensions, cache identifiers and other table metadata remain readable. Earlier copies in backups, filesystem snapshots or exported files need their own retention policy. An existing database can also retain plaintext fact text and FTS index entries from before encryption was enabled. [SQLite VACUUM](https://sqlite.org/lang_vacuum.html)

Stop database writers before key rotation. Run `cortexdb db-rotate-key --db ./memory.db --dry-run` to check the configured key and get counts for live facts, encrypted history and embeddings. The actual rotation reports the new key file. Configure that key for every process that reopens the database.

## Verify a local container build

```sh
docker build -t cortexdb:local .
bash scripts/smoke-container.sh cortexdb:local
```

The smoke test connects to MCP HTTP, then starts project-scoped REST and verifies an authenticated write and search. CI runs the same checks on Linux amd64 and arm64. A release-tag push runs these checks before npm and GHCR publication. Manual release workflow runs build and verify without publishing.

## Run the REST stability probe

```sh
npm run build:cli
node scripts/soak-rest.mjs --duration-seconds 604800 --interval-ms 1000 > soak.jsonl
```

The probe starts REST with a temporary SQLite database and repeatedly checks liveness, idempotent writes and search. Use `--scratch-dir` to select an existing directory for the temporary database. The probe emits hourly progress with peak process RSS and checks database integrity and fact count at shutdown. A completed run ends with a `passed` event. An interrupted run ends with `interrupted`; an unexpected gap between cycles fails the probe. Keep the JSON Lines report as the evidence for the duration that actually ran.
