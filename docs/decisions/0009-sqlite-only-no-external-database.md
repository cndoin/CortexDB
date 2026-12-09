# ADR-0009: SQLite as the only database

**Status:** accepted

## Context

The stack table in the brief lists SQLite WAL as the main database and explicitly says not to introduce Redis, Neo4j,
PostgreSQL or Kubernetes by default. Module 08 adds the same instruction for vector search: evaluate `sqlite-vec`, USearch
and embedded options *to avoid pulling in a large external dependency*.

The project's stated advantages make this more than a preference. "本地优先" (local-first), "一条命令完成安装" (one command to
install), "外部数据库依赖：默认不需要" (no external database by default) and "空闲轻量服务内存 ≤100 MB" are all claims about a
single process holding a file. A separate database server breaks all four at once.

## Decision

**One SQLite file, opened in WAL mode.** Everything the engine needs lives in it:

- Facts, edges, the commit ledger and the redirect index as ordinary tables.
- Full-text search as **FTS5**, so the lexical index is inside the same file and updated in the same transaction.
- Vectors as a table plus an exact in-process scan, with the embedding cache keyed on `embeddingKey(model, content)`.
- The graph as **CSR built in memory** from the edge table, not as a second store.
- Transactions as SQLite transactions, with `synchronous = FULL` — the durability claim is one statement, not a distributed
  protocol.

The consequence that shapes the code: a search is one connection, and there is no cross-store consistency problem to
reason about because there is no second store.

## Consequences

**Makes easy:** install is `npm install` plus a file path; a backup is a file copy (or `VACUUM INTO` for a consistent
snapshot while running); erasure is one transaction across all surfaces (ADR-0005); and there is no second service to
supervise.

**Makes hard, and this is stated rather than glossed:** exact vector scan does not scale. Measured, a scan costs 0.63 ms at
2k memories, 2.59 ms at 10k, 12.77 ms at 50k, and extrapolates to about **255 ms at 1M** against a 100 ms target. Module 08
therefore has real unfinished work — the ANN index — and this record is the reason it is BLOCKED rather than deferred: an
index inside the same file is the only shape that keeps the decision true.

**Checked by:** `scripts/measure-exact-scan.ts` (`npm run measure:scan`) produced the numbers above;
`tests/storage.test.ts` covers transactional behaviour and the column-presence migration;
`tests/maintenance.test.ts` covers the online backup (`VACUUM INTO`); `tests/chaos.test.ts` covers recovery.

## Rejected alternatives

**PostgreSQL + pgvector.** The default answer for vector search at scale, and it converts "install with one command" into
"install a database server". Rejected on the four claims above.

**Qdrant or another vector service.** The brief lists Qdrant as a competitor to learn from, not a dependency to take. The
same problem: a second process with its own durability story, and a consistency boundary between the fact store and the
vector store that this design does not have to reason about.

**A separate embedded vector library (`sqlite-vec`, USearch).** Kept on the table rather than rejected. `sqlite-vec` would
preserve the single-file property; USearch would add a native dependency. Neither has been adopted, and the ADR records that
as a live question rather than a settled one.

**Redis for the activation counts (ADR-0012).** A second store for a small integer, in a system whose premise is one file.
