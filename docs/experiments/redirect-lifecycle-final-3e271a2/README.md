# Final runtime 3e271a2 — shared-store lifecycle revalidation

**Passed.** This is an independent re-run on exact runtime commit
`3e271a2cbb49167916c18bdbe7518b8ea118c093`, tree
`6bbfed1719648c4841bdb2677c6fd226a6d33afc`. Its CLI was built by the separate
validation checkout and copied unchanged into a fresh clone whose commit/tree
were rechecked before execution. There were no runtime code edits for this run.
The compiled MCP server SHA-256 was
`d5d54999c83f07ce53409392ef617e1a12a92f32d2c9964594b54a7a60709b12`; the compiled
redirect-coordinates module SHA-256 was
`242e71014470136b6ade53f9f2dc2cb1818cb13ef2559f72eac1fc04fe2291ef`.

The run re-used the earlier 42-group matrix, plus one modern coordinate
corruption/repair control. All data was newly generated and synthetic. Three
real stdio server processes used launchers exported for Codex, Claude Code and
Gemini CLI; these were not signed-in AI clients or model sessions.

| Observed | Result |
|---|---:|
| Elapsed | 44.618 s |
| Complete competing lifecycle groups | 42 |
| MCP tool calls | 432 |
| Erase vs replay/link | 12 groups; 9 replay-before / 3 erase-before; 11 link-before / 1 erase-before |
| Erase vs strict correction | 12 groups; 6 correction-before / 6 erase-before |
| Rollback vs replay/read | 12 groups; 6 replay-before / 6 rollback-before |
| CLI import of stale snapshot vs erase | 6 groups |
| Warm independent stdio connections seeing a new imported chain | 3 |
| SQLite lock failure, then same-key success after release | 1 |
| Modern derived-coordinate corruption detected and precisely repaired | 1 |
| Restarted processes / all child processes closed | 3 / 6 |
| Independent reconciled event rows | 445 |
| Unique successful request keys / durable receipts | 81 / 81 |
| Erased tombstone receipts / rolled-back receipts | 36 / 12 |
| Failed strict keys with no receipt | 6 |
| Persisted memory nodes / commits | 35 / 99 |
| Graph / redirect pairs consistent | yes |
| SQLite quick, full integrity and foreign-key checks | passed |

The deliberate modern control modified only a derived index time in the fresh
synthetic database to a syntactically valid incorrect time. A read-only
structural check explicitly reported a mismatch with the original ledger.
Rebuild restored the exact original effective and recorded coordinates, and
historical resolution and the final independent persisted-coordinate check
passed. This does not prove every kind of unavailable legacy event can be
reconstructed: records with missing or unprovable target lineage, including
some old/imported edges, retain the documented fallback boundary.

See [summary](summary.json), [independent verifier output](independent-verification.json)
and [raw synthetic events](wire-events.jsonl.gz). The exact uncompressed original
log SHA-256 is
`7ce0eedb3434923d75767b9f9bc8bd4e6bd660e755580776c68dbcc51bb9f681`.

## Reproduce

From a pinned, already-built checkout with its dependencies installed, use
fresh output storage:

```sh
node docs/experiments/redirect-lifecycle-final-3e271a2/final-matrix.mjs \
  /path/to/built-3e271a2-checkout /path/to/fresh-synthetic-output 12
python3 docs/experiments/redirect-lifecycle-final-3e271a2/verify-final.py \
  /path/to/fresh-synthetic-output
```

The original and repaired negative controls from the earlier runtime versions
remain separately archived. This run does not replace their original failure
records. The database, bearer tokens, private profiles, temporary configuration
and binaries are not included; the harness and independent verifier can create
and check a new fixture.

## Separate auxiliary project-isolation boundary (not a pass)

An earlier small compiled loopback REST fixture at **f9b21b**, not this final
runtime candidate, attempted three independent project/tenant scopes across two
server processes. The same request key initially succeeded independently in all
three scopes, and the explicitly forged scope header returned HTTP 403 as
expected. A cross-project foreign-endpoint link request then returned HTTP 500
with the generic result `{"error":"internal error"}`, rather than the expected
controlled 4xx. The test stopped at its original failed assertion; it did not
complete the remaining isolation operations or inspect persisted final state.
No payload data was returned on that failure, but this is **not** a complete
cross-project isolation or ideal error-classification validation. The original
failed [summary](auxiliary-project-summary.json), [harness](auxiliary-project-isolation.mjs)
and [event evidence](auxiliary-project-events.jsonl.gz) are preserved separately.
Only the fixture machine's absolute stack path was redacted in the summary and
exactly one event-log occurrence (line and column preserved). The uncompressed
original source log SHA-256 is
`d47b63ec7ed3f2438f0de31d835068dd7c0a2742397cb954d6d6703ea8d2654a`;
the archived redacted uncompressed log SHA-256 is
`f8a93693c1232b713a6b7c8e0eb4b6c890bb89f25647e867bce9d114728661aa`. All experimental results and event fields are otherwise unchanged.
No raw fixture bearer credentials or configuration are included. No additional
runtime modification was attempted for this auxiliary boundary.
