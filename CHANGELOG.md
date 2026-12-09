# Changelog

## Unreleased (next/cortexdb-v2)

### Added

- Versioned SQLite migration and permanent memory-ID reservations.
- Idempotent MCP upserts via `request_id` and Inspector HTTP upserts via `Idempotency-Key`.
- `db-check`, `db-checkpoint`, `db-backup`, and `db-restore` commands. Backup and restore create a checked SQLite snapshot at a fresh path.
- Startup-selected project database files via `CORTEXDB_NAMESPACE` and an SQLite-enforced read-only MCP mode.
- Multi-process, interrupted-write, migration, backup, and MCP trust-boundary regressions.

### Changed

- Automatically assigned memory IDs are UUID-backed. Existing IDs are preserved. Rolling back a creation leaves its ID and retry key reserved.
- Writable databases use WAL with SQLite `synchronous = FULL`. New files request private permissions on platforms that support them.
- MCP writes use `AI_INFERRED` even if the legacy `source` parameter requests greater authority. The context compiler places only user-stated rules in the critical constraints block.
- Earlier V2 changes added transactional rollback and batches, cross-process refresh, Chinese lexical indexing, deterministic version redirects, opt-in hybrid retrieval, and compact omission notices.
