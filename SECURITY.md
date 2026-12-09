# CortexDB security

## Reporting

Use the repository's [private vulnerability reporting page](https://github.com/cndoin/CortexDB/security) when private reporting is enabled. Include the affected commit or version, platform, configuration and steps to reproduce on a synthetic database. Send sensitive logs and memory contents through a private channel. For public issue reports, share sanitized diagnostics.

## Local trust boundaries

- The Inspector and MCP process use the OS account's access to the chosen SQLite database. A project namespace selects a separate database at startup. Use OS permissions to enforce separation between users or services.
- For integrations with read access, start MCP with `CORTEXDB_READ_ONLY=1` and an existing database. Read access includes stored content and its available history. Treat exported snapshots as sensitive data.
- MCP writes remain inferred. Use the local Inspector to record user-confirmed constraints. Advisory rules and the policy result provide information to the calling agent. The host must enforce its own execution permissions.
- New data files and snapshots request owner-only permissions on systems that support them. Review the permissions on pre-existing databases, their parent directories and all backup copies separately.
- Transaction rollback records operations in history. Treat privacy erasure as a separate lifecycle operation. See the [development status](DEVELOPMENT_STATUS.md) for outstanding controls.

## Recovery

Use `db-check` to inspect an existing database. From a known healthy snapshot, use `db-restore` to create a new database and point the restarted service at the recovered file. Keep the affected original available for diagnosis.
