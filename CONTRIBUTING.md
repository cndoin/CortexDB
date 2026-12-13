# Contributing to CortexDB

Two rules shape everything else here, and both come from the same place: this project makes claims, and a
claim that has not been measured is a liability rather than an asset.

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), which states these same two rules as conduct
rather than as review policy -- because that is what they are here, and because a contributor deserves to know the
standard before writing the pull request rather than after it is closed.

**Do not fake a measurement.** No test, benchmark, coverage or performance number may be invented,
approximated, or carried over from a different commit. If you cannot measure something, say so and mark it
`BLOCKED` — that is a valued contribution, not an admission.

**Do not lower a bar to make it pass.** A failing test is information. If a change makes a test fail and the
test was right, fix the change. If the test was wrong, fix the test and say in the commit message why it was
wrong. Deleting or weakening a test to get a green run is the one thing that will get a pull request closed.

## Getting set up

```bash
git clone https://github.com/cndoin/CortexDB
cd CortexDB
npm ci
npm run typecheck
npm test
```

Node 22 or newer. On a machine without a C toolchain, `npm ci --ignore-scripts` works because
`better-sqlite3` ships a prebuilt binary — but CI runs the real install, so a change that only builds with
`--ignore-scripts` will fail there.

```bash
npm run benchmark -- --suffix .mine   # the 510-query regression
npx tsx scripts/ablation.ts           # the transition-matrix study
npm run build && npm run e2e          # the browser suite (owns its own server)
npm run coverage                      # line/branch/function coverage, no new dependency
```

## What a pull request needs

1. **A failing test first.** Describe in the commit message what was wrong and how the test would have
   caught it. A fix with no test is a fix that will regress.
2. **Fresh numbers.** `npm test` and `npm run typecheck` clean. If you touched retrieval, run the benchmark
   and paste the tier-A table into the pull request. If quality moved, explain why — a move is not
   automatically a regression and not automatically an improvement.
3. **No unrelated reformatting.** A diff that mixes a fix with a whitespace sweep cannot be reviewed, and
   the reviewer will miss the fix.

## The parts that are load-bearing

Some code exists because a specific bug shipped once. Changing it usually re-breaks that bug, so the tests
around it are unusually specific — read them before touching the code.

| Area | The invariant | Why it exists |
|---|---|---|
| `src/engine/temporal.ts` | Half-open intervals `[start, end)` | A closed interval makes the boundary instant belong to two versions at once, and `asOf` then answers with both |
| `src/storage/service.ts` `upsert` | An injected clock wins over the wall clock | A pinned run could not see its own writes, so a stored rule appeared not-yet-in-force and `memory_verify` returned ALLOW |
| `src/engine/compiler.ts` `isTrustedConstraint` | Only user-stated guardrails with no instruction override reach `CRITICAL_CONSTRAINTS` | That block is where the model is told to OBEY; anything injected there has been laundered into policy |
| `src/engine/router.ts` | The guardrail path is unconditional | A rule must not depend on the intent classifier to be seen — procedural questions are exactly the ones that precede a destructive action |
| `src/engine/tc-synppr.ts` | Dangling mass is redistributed through the teleport vector | A solver that loses mass returns plausible rankings that are wrong |
| `src/storage/erase.ts` | Erasure covers six copies, not one | Deleting the row leaves the text in the FTS index, the ledger and the version chain |

## Adding an algorithm

New ranking or propagation logic needs three things before it merges, and the reason is that a new algorithm
is the easiest place to accidentally measure your own fixture:

1. **A reference implementation.** An exact or brute-force version that the fast path is checked against. The
   transition matrix and the power iteration both have one; the tests assert they agree to 1e-6.
2. **An ablation.** What does this parameter, factor or path actually contribute, measured by turning it off
   on data that can discriminate? `ABLATION_RESULTS.json` records the honest answer for the current matrix,
   including the factors that showed no measurable contribution.
3. **A corpus that can tell the difference.** This is where two rounds were wasted: the 510-query corpus is a
   functional graph (out-degree ≤ 1), so every row normalises to 1.0 and all five weights cancel exactly. Ten
   configurations produced identical numbers to two decimal places. If a corpus cannot fail, it is not a test
   — check that the metric moves on a deliberately wrong configuration before trusting it.

If an experiment produces a negative result, it belongs in the repository. `src/benchmark/ablation-findings.ts`
exists to hold exactly that.

## Feature flags

Experimental work stays behind a flag that defaults to off, with a stated fallback. `FULL_WEIGHTS` in
`src/engine/weights.ts` is the pattern: a real configuration, exercised by tests and the ablation script, and
not the default because it has not earned it.

## What we will ask you about

- **"How did you verify this?"** — for anything not covered by an existing test.
- **"What happens when it fails?"** — for anything touching writes, clocks or policy.
- **"Does the benchmark move, and is that move real?"** — for retrieval changes. Include the tier-A table and
  say whether every baseline moved with it; if all six systems slow down together, that is the machine.

## Reporting a bug

Include the commit SHA, the Node version and platform, and the smallest input that reproduces it. For a
retrieval bug, the query and the ids you expected are worth more than a description — a ranking disagreement
is usually a data-shape question, and the query usually answers it.

Security issues go to the address in [SECURITY.md](SECURITY.md), not to a public issue.

## Licence

Contributions are MIT, matching the project. By opening a pull request you confirm you have the right to
submit the code under that licence.

## Third-party plugins

Follow the [plugin development guide](docs/plugins.md). Include the client version,
configuration location, minimum permissions and a runnable compatibility check.
Use generated fixtures and keep personal databases and credentials out of test logs.

## Documentation preview

Install the pinned documentation builder and generate the static site from the repository root.

```sh
python -m pip install -r requirements-docs.txt
python -m mkdocs build --strict
python -m mkdocs serve
```

The Documentation workflow uploads `cortexdb-docs` for branch and pull request previews. To publish on GitHub Pages, set the repository's Pages source to GitHub Actions and run the Documentation workflow on the default branch.
