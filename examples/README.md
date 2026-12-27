# Real local temporal recovery demo

This example exercises the **compiled CLI and Python SDK**, using a new disposable SQLite database and two real loopback service processes. No model weights, existing agent configuration, API keys, or user memories are needed.

```sh
npm ci --ignore-scripts
npm run build:cli
python examples/temporal-recovery.py
```

Verified example output:

```text
CortexDB | Synthetic temporal recovery demo
Current              The fictional lantern observatory roof is copper.
Before correction    The fictional lantern observatory roof is timber.
At correction        The fictional lantern observatory roof is copper.
Correction commits: +1 | Same-key retry after restart: +0 | Exact receipt: yes
PASS: both temporal views verified; temporary database removed.
```

The API writes are recorded as `AI_INFERRED`; callers cannot self-elevate trust by claiming `USER_STATED`. The script verifies that boundary too. The script writes one original fact, corrects it with `replaces` and a request key, stops the service, then reopens the same temporary database. It asserts that retrying with the identical request key returns the exact original correction receipt and creates no new commit. Current and historical retrieval assert **both inclusion and exclusion** by ID, not just that a keyword appears. For machine-readable results, add `--json`.

This demo intentionally uses sparse retrieval and a normal process restart. It does not establish power-loss durability, semantic reasoning accuracy, model behavior, or multi-machine concurrency. The separate `test_correction_lost_ack_preserves_current_and_historical_views_after_restart` Python SDK test additionally drops the acknowledgement after the server has committed, then performs the same keyed recovery. The demo is a safe first-run example, not an exhaustive benchmark.

For optional, isolated operation/restart stress probes with concurrent Python SDK clients and replay of unknown outcomes after a process kill, see [operational recovery probes](../docs/benchmarks/operational-recovery-2026-12-27.md). They use synthetic disposable databases and never connect to real agent data.
