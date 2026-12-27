# Competing strict corrections across three installed stdio processes

**Result: passed.** A separate, fresh synthetic database was used after the
[12-minute sequential shared-memory soak](../shared-memory-soak-eb8fe8e/README.md).
The installed package was built from
`eb8fe8e16f0137b44d2e58b19442747dc77a04a3`. Three independent stdio servers
used launchers exported for Codex, Claude Code, and Gemini CLI; no actual
client AI sessions, REST service, sign-in, model inference or user data.

| Observed | Count |
|---|---:|
| Elapsed seconds | 302.209 |
| Completed competing groups | 79 |
| Competing requests, three per group | 237 |
| Groups in which client request windows overlapped | 79 |
| Successful strict correction / expected strict tool errors | 79 / 158 |
| Failed competitor key retries still rejected | 158 |
| Failed competitor keys present in persisted receipts | **0** |
| Exact winning receipt replays | 162 |
| Latest / historical-as-of / replacement chain reads | 83 / 79 / 83 |
| Process restarts and after-restart checks | 4 / 4 |
| MCP tool calls | 881 |
| Persisted nodes / commits / durable receipts | 158 / 158 / 158 |
| Live / closed memories / directed REPLACED_BY edges | 79 / 79 / 79 |
| Full SQLite integrity and foreign-key checks | passed |
| All started child processes closed | 7 / 7 |

Every group began with an initial write. All three processes then received a
strict correction request for the same predecessor with distinct request keys
and replacement contents. Dispatch order rotated between groups; all three
client request windows overlapped (latest send <= earliest result), rather than
waiting for one correction before sending the next. The actual database may
serialize its transactions, so this observation does not claim overlapping
transaction execution.

Exactly one contender returned a successful tool result in each group. The
other two returned ordinary MCP tool errors explicitly identifying an already
invalidated predecessor under strict_replaces; no transport or JSON-RPC
protocol errors were counted as expected failures. Each loser then successfully
replayed the winning request's exact receipt and retried its own failed key,
which remained rejected. Independent log reconstruction and the completed
database verified the durable request-key set contained only the initial and
winning keys, with no extra committed nodes, edges or receipts. The winning
counts (Codex launcher 27, Claude Code launcher 24, Gemini launcher 28) are
evidence that every process could acquire the correction, **not a speed or
agent-quality ranking**.

## Reproduce

Requires Node.js 22+ and an already installed, pinned CortexDB package with
dependencies present, plus Python 3/sqlite3 for independent verification.

```sh
node docs/experiments/strict-correction-race-eb8fe8e/compete.mjs \
  /path/to/installed-consumer /path/to/new-synthetic-race-output 300
python3 docs/experiments/strict-correction-race-eb8fe8e/verify-race.py \
  /path/to/new-synthetic-race-output
```

The output directory must be fresh: no prior database or event log will be
overwritten. Each group is paced at roughly 3.75 seconds, with a five-minute
minimum target of 60 complete groups. The process roles and restart target are
rotated; the request keys and contents are synthetic. The harness stops at an
unexpected outcome instead of masking errors by retrying.

[Summary](summary.json), [independent verifier result](independent-verification.json),
[exact original event log, gzip](wire-events.jsonl.gz), and
[committed evidence checksums](SHA256SUMS.txt) are included. The original
uncompressed synthetic event stream SHA-256 is
`ec0d6ed71c6dacc1b6cf3a65fab00afeb3f7ce38a963e5e5c1aabf4368a63d7a`.
The tested package tarball SHA-256 is
`acd4a1f6f6acd11e776eb8d15a60b07993cb954f9815e645ea8e65f4a1f59360`.

No temporary configuration files, database, credentials, absolute machine
paths or package binary are included. The independent full database audit can
be rerun using a new fixture. This is an exact installed-package synthetic
stdio race test, not evidence of physical power-loss behavior, Windows native
client validation, actual AI sessions, or general production throughput.
