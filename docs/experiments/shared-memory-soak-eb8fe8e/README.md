# Multi-process shared-memory soak, installed CortexDB eb8fe8e

**Result: passed**. This was a real 722.027-second test of three independent
stdio CortexDB servers using the installed package built from
`eb8fe8e16f0137b44d2e58b19442747dc77a04a3`. Their launchers came from the native
configuration exports for Codex, Claude Code, and Gemini CLI. They shared one
new synthetic SQLite database. These were not signed-in native AI clients:
no model calls, client GUI, or personal profile changes were involved.

| Check | Observed |
|---|---:|
| Complete write/correction cycles | 698 |
| Unique writes / committed mutations / durable receipts | 1,396 / 1,396 / 1,396 |
| Exact keyed cross-process replays | 1,408 |
| Latest / historical-as-of / version chain reads | 710 / 698 / 698 |
| Strict replacements of already closed predecessors rejected | 70 |
| Child process restarts | 12 (4 per launcher) |
| Total MCP tool calls | 4,980 |
| Synthetic event rows | 5,022 |
| Live / closed memories | 698 / 698 |
| REPLACED_BY edges | 698 |
| SQLite quick / full integrity / foreign-key checks | all passed |
| Independent log and database reconciliation | passed |

The independent audit recovered every write/replay pair and checked the
direction of each replacement edge, current/historical retrieval IDs, balanced
restart roles, and termination of all 15 child processes. See
[summary](summary.json) and [independent verification](independent-verification.json).

## Reproduction

Run [soak.mjs](soak.mjs) with Node.js 22+ and an **already installed, pinned**
CortexDB package (in a consumer directory including node_modules), choosing a
fresh output directory outside the package:

```sh
node docs/experiments/shared-memory-soak-eb8fe8e/soak.mjs \
  /path/to/installed-consumer /path/to/fresh-synthetic-output 720
python3 docs/experiments/shared-memory-soak-eb8fe8e/verify-log.py \
  /path/to/fresh-synthetic-output
```

The harness generates all three configurations from the installed package,
validates the common synthetic DB selection and absolute Node executable, then
starts and supervises the three separate stdio services. It rotates roles at
roughly one complete cycle per second: write the initial 12-unit value, strictly
correct it to 29 units, verify current and historical lexical retrieval and
replacement chain from other processes, then retry the two request keys.
Every tenth cycle specifically rejects a strict correction of an already
invalidated predecessor; every minute one process is restarted and its replay
and latest retrieval are checked. No failed assertion is masked by retrying.

## Evidence and limits

The archived [synthetic JSON Lines evidence](wire-events.jsonl.gz) is the exact
original request/result event stream, compressed without changing its bytes.
The original uncompressed SHA-256 is
`02c050e00f00322369c3fc74f66b891f2c5f53e4437fd7041719299ab5ce1750`.
[Checksums](SHA256SUMS.txt) identify the committed scripts and evidence. The test
tarball SHA-256 was
`acd4a1f6f6acd11e776eb8d15a60b07993cb954f9815e645ea8e65f4a1f59360`.
The summary omits the absolute local consumer path; the raw event stream has no
profile, environment, database path, or credentials. The synthetic database,
temporary configurations, local environment and package binaries are not
included. To independently repeat the DB integrity checks, generate a fresh DB
using the harness and run its separate verifier. The original full-DB
verification output is preserved here.

This verifies an exact installed-package synthetic sequential cross-process
workload, not production throughput, simultaneous write races, actual Windows
installations, physical power loss, or native signed-in agent tool execution.
