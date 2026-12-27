# Operational recovery probes · 2026-12-27

These reproducible probes exercise the compiled CLI through the real Python REST SDK, using only disposable synthetic SQLite files on the loopback interface. Run from repository root using Node >=22 and Python 3:

```sh
npm ci --ignore-scripts
npm run build:cli
python examples/concurrent-recovery-probe.py
python examples/crash-replay-probe.py --cycles 12 --batch 20
```

Do not run Python with `-O`: the probes deliberately use assertions to stop on any mismatch. The crash probe requires a POSIX process environment and deliberately sends SIGKILL **only** to its disposable child service.

## Measured baseline

Measured on isolated cloud Linux using commit `1250df770f059e0919ce8dd11560aa308ac8fea3`, Node v24.24.0; sparse search, no model. CLI rebuilt successfully. These are small synthetic operational checks, not generic retrieval accuracy, production load or hardware claims.

| Probe | Result |
| --- | --- |
| two concurrent service processes, one 8-thread client pool sharing one local SQLite file | 81 distinct seeds and 81 distinct corrections, each submitted twice, duplicate keys interleaved across both services |
| duplicate seed/correction receipts and after restart | 162 duplicate pairs exact; 81 exact correction receipts replayed after normal restart |
| current and historical ID inclusion/exclusion | 810 exact reads across both services, before and after normal restart |
| mismatched request content | 20/20 rejected; unchanged stats |
| final ledger | 162 nodes (81 live, 81 invalidated), 81 edges, exactly 162 commits |
| SQLite checks | quick_check ok; foreign_key_check empty |
| elapsed (concurrent probe) | 16.39s for this run; seed-submit elapsed p50 34.548ms, p95 127.095ms, inclusive of concurrent server/SDK scheduling |
| Linux process-kill/replay | 12 SIGKILL/restart cycles, 20 concurrent attempted writes each, 12 acknowledged anchors |
| acknowledgement split | 11 acknowledged, 229 outcome-unknown, 1 independently committed but unacknowledged (cycle 9 had four commits but three acknowledgements) |
| replay | all 11 acknowledged receipts and 12 anchors exact; all 240 keyed attempts recovered to exactly 252 commits including anchors |
| SQLite checks | quick_check ok; foreign_key_check empty |
| elapsed (crash probe) | 23.66s |

The observed numbers depend on scheduling: a later run may yield a different split of acknowledged and unknown outcomes. The probe asserts receipt and ledger invariants, not a required count of lost acknowledgements. A normal process restart or Linux SIGKILL does not demonstrate physical power-loss durability or multi-machine concurrency. No encrypted optional driver, real AI model, real user data or Windows agent host is used.

The stress scripts are opt-in examples rather than hard real-time gates. Scratch DBs and logs are deleted when each probe exits.

## Expanded concurrency and live-backup probe

```sh
python examples/concurrent-recovery-probe.py --keys 301
python examples/online-snapshot-probe.py
```

A second concurrent run on the same baseline increased the corpus to 301 distinct seeds and 301 corrections. 602 attempts per write phase, 301 exact restart replays, 3,010 exact current/historical reads, 20 rejected mismatched keys; 602 final commits, 301 live and 301 invalidated nodes, 301 edges, quick_check ok / foreign_key_check empty. Elapsed 42.83s, seed response p50 54.134ms / p95 204.587ms; shared cloud load may vary.

The live-backup probe wrote 120 seeds, then took three CLI snapshots while a separate writer corrected all 120. Exact counts at the bracket surrounding each backup call show the live service advanced during the backup. Each was restored by CLI to a new file, verified independently, and an attempted overwrite was rejected. Across three restored files: 360 exact current ID lookups, 69 exact historical ID lookups and 69 same-key correction replays, with restored commit totals unchanged. SQLite quick_check ok and foreign_key_check empty for each copy.

| Snapshot | Commits before call | Snapshot commits | Commits after call | Historical/replay checks |
| --- | ---: | ---: | ---: | ---: |
| 1 | 121 | 130 | 132 | 10 |
| 2 | 132 | 139 | 141 | 19 |
| 3 | 141 | 160 | 166 | 40 |

Source reached exactly 240 commits. The run took 13.31s. A snapshot may intentionally contain fewer corrections than the eventual source; the restored queries must agree with that snapshot, not with future writes.

These probes measure plaintext databases only and distinguish application-level consistency from hardware or multi-host durability.

## Scoped Agent clients and review queue

```sh
python examples/scoped-review-probe.py
```

On the same baseline, the real Python SDK connected to two loopback REST services with separate writer, reader and admin credentials in two isolated review-required projects. Both projects reused the same 16 UUIDs for distinct candidate contents; 32 unique submissions and 32 retries had identical candidate IDs in their own scope and no duplicate records. Before approval both project ledgers were empty. All 32 candidates were verified and promoted by admin clients with synthetic evidence references. 64 current reads (both processes), 64 cross-project isolation lookups, and nine denied operations passed. Writer credential rotation was applied atomically while both services remained running: retired credentials returned 401 on both, the replacement credential worked, and an incorrect project assertion returned 403. There were exactly 16 commits per project; 198 audit events contained no test token, current credential full digest or memory text. Elapsed 4.05s.

The scoped probe uses role/token isolation but does not test external identity providers, live Agent integrations, TLS reverse proxies or OS-user filesystem isolation. It checks evidence gating, not the truth of real external evidence.

An independent existing targeted suite was also run with the compiled CLI: `tests/tenancy.test.ts tests/project-runtime.test.ts tests/mcp-http.test.ts tests/write-contract-rest.test.ts` (35/35 pass, 21.69s).

## Integrated core snapshot: independent protocol and concurrent review checks

The compiled CLI and Python SDK of core snapshot `c87df700f316f233a2307b102d1654dfdbb2f81a` were copied to and tested from an independent checkout. These are disposable synthetic local service checks, not security certification or external AI usage.

```sh
python examples/transport-origin-probe.py
python examples/receipt-content-corruption-probe.py
python examples/strict-correction-race-probe.py --allow-generic-500
python examples/review-race-probe.py --allow-generic-500
```

| Check | Measured on c87df70 |
|---|---|
| Foreign Origin (including a text/plain JSON write), null Origin, rebound Host/Origin, 127-prefix non-loopback Host | 4/4 refused HTTP 403; zero commits. Valid native and same-origin write each added one commit. |
| Same-shape stored receipt corruption (change only after-image content, keep ID/commit and other fields) | Retry after restart refused HTTP 500, original commit count stayed 1. Baseline before fix incorrectly returned changed text as success. Offline shape-only validation cannot detect all well-typed edits; this test does not establish tamper-proof storage. |
| Strict predecessor race, four clients, two real services on one SQLite file | 40 distinct predecessors, 160 competing attempts; exactly 40 accepted and 120 refused, all losing attempts returned generic HTTP 500 at this snapshot (diagnostic mapping defect). No extra commits. 40 cross-process replay receipts, 40 restart replays, 40 differing-strict-flag refusals, 80 exact current and 80 historical lookups. Final 80 commits/40 current/40 invalidated/40 edges; quick_check ok, foreign_key_check empty. 7.10s. |
| Scoped-review probe rerun | 32 candidates, 32 same-ID duplicate records, 32 promotions, 64 exact current and 64 scope-isolation checks, nine denied requests, two live service revocations, 198 audit events, 16 commits per project. 2.51s. |
| Competing candidate review decisions on two services | 30 candidates ×4 concurrent decisions =120 attempts; in the measured rerun, 15 approved and 15 rejected, 60 opposite decisions refused with generic HTTP 500 (diagnostic mapping defect), 30 same-decision replays, 60 exact current reads, persisted decision states on restart, 15 commits, quick_check ok and foreign_key_check empty. 5.242s. Which decision wins depends on scheduling. |

`--allow-generic-500` exists only to reproduce the measured status-code deficiency while still asserting atomic storage invariants. The strict probe without that option requires an explicit client conflict response and fails on a generic 500. A runtime refusal due to detected corrupted storage is different from a benign concurrent conflict; the former may appropriately remain an internal failure. Candidate review race also verifies state and write counts, not correctness of an external reviewer's evidence.

## Ten-minute baseline soak

```sh
python examples/bounded-soak-probe.py --seconds 600 --interval 0.5 --restart-every 60
```

The ten-minute run was actually executed on baseline `1250df770f059e0919ce8dd11560aa308ac8fea3` (same probe logic with legacy/non-strict correction schedule, prior to the optional strict variant). One continuous service and a second service restarted normally roughly every minute shared one disposable local SQLite file. Four read checks per iteration used both current and historical queries. The probe enforced expected ledger counts and exact same-key receipts across services.

| Metric | Observed baseline |
|---|---:|
| Wall elapsed | 601.08 s |
| Iterations / exact reads | 1,171 / 4,684 |
| Correction writes / exact replays | 98 / 108 |
| Normal worker restarts | 9 |
| Final nodes / current / invalidated / edges / commits | 122 / 24 / 98 / 98 / 122 |
| Anchor process sampled first / peak RSS (Linux KiB) | 57,328 / 84,616 |
| Highest sampled worker RSS (Linux KiB) | 75,024 |
| Search request elapsed p50 / p95 | 12.927 / 207.860 ms |
| SQLite quick_check / foreign_key_check | ok / empty |

The baseline uses 24 synthetic topics; correction scheduling repeatedly samples two topics. This deliberately bounded test runs at a nominal half-second pace with concurrent checks and other development load on the shared cloud host. It does not establish sustainable throughput, memory-leak absence, general retrieval accuracy, a production SLA or user hardware performance. RSS is sampled and therefore not a continuous peak measurement.

## Integrated snapshot: process-kill strict correction

```sh
python examples/strict-crash-replay-probe.py --cycles 12 --batch 16
```

The same c87df70 compiled snapshot passed 12 Linux SIGKILL/reopen cycles during actual concurrent strict corrections, not just new-fact writes. All 192 predecessors were initially acknowledged; the following 192 competing-to-run requests each attempted to replace an independent predecessor with `strict_replaces=true` and a unique durable key. There were 21 acknowledged corrections and 171 transport-unknown outcomes. One additional correction was found committed on reopening SQLite but lacked an acknowledgement in the caller (third cycle: four persisted, three acknowledged). No required lost-ack count is assumed by the script. All keys successfully converged on 192 unique corrections; the 21 acknowledged receipts matched exactly, 192 same-key second replays were exact, and 384 current/historical lookups checked the specific IDs. Final 384 commits/192 live/192 invalidated/192 edges, quick_check ok and foreign_key_check empty. Elapsed 25.56s.

Existing probes rerun on the same snapshot: the 12-cycle new-write kill test yielded 20 acknowledgements/220 unknown, exact 20 receipts and 12 anchors, 252 final commits, no independently persisted unacknowledged request in that particular run. Three online backup snapshots at 127/135/143 commits restored to independent files (source ended 240), 360 exact current reads, 45 historical reads and 45 replays. The 81-key concurrent probe rerun had 810 exact current/historical reads, 81 restart receipt replays, 20 key mismatches refused and 162 exact commits. All had clean SQLite checks. These are observed Linux process-level behaviors only; no physical power loss, remote filesystem, multi-host or production claim.

## Explicit conflict protocol rerun on candidate build

After the typed 409 conflict response fix, both races were rerun from an additional independent checkout with confirmed candidate compiled CLI + source SDK `0af4039b72d39449955a33d67bcb1f684316b461`. The probes require HTTP 409 by default; no `--allow-generic-500` was supplied.

```sh
python examples/strict-correction-race-probe.py
python examples/review-race-probe.py
python examples/transport-origin-probe.py
python examples/receipt-content-corruption-probe.py
```

- Strict race: 40 predecessors, 160 competing requests, 40 unique winners and **120/120 stale-predecessor HTTP 409** (zero generic 500), 40 key/flag mismatch refusals, 40 exact cross-process +40 exact post-restart receipts, 80 current and 80 historical ID checks. Final exactly 80 commits/40 current/40 invalidated/40 edges. 7.25s, SQLite checks clean.
- Review race: 30 candidates, 120 concurrent requests, 14 approved and 16 rejected (schedule-dependent), **60/60 opposite-decision HTTP 409**, 30 exact same-decision-state replays, 60 exact current checks, persisted states and exactly 14 approved commit records after restart. 2.923s, SQLite checks clean.
- Origin guard still refused all four foreign/null/rebound cases before any commit, while native and same-origin writes succeeded.
- Same-shape corrupted receipt still refused HTTP 500 after restart with unchanged one commit; corruption is not a valid client conflict and intentionally retains internal-failure status.

These tests close the measured protocol diagnostic gap without mixing candidate evidence with older c87df70 runs. The status checks prove actual HTTP behavior, not a generalized external-agent SDK installation or authentication claim.

Candidate `0af4039` independently reran the strict process-kill scenario: 12 cycles, 192 corrections, 19 acknowledged/173 unknown, and one independently persisted unacknowledged correction (eighth cycle: two persisted, one acknowledged). All 192 unique corrections converged after reopen, 19 acknowledged receipts and 192 same-key checks were exact, 384 current/historical IDs matched, final 384 commits/192 live/192 invalidated/192 edges, SQLite checks clean. The run used 17.25s. No physical power-loss claim. Three live snapshots restored 127/135/144 commits, with 360 current reads, 46 historical reads, 46 exact replay receipts, source 240 commits, quick/FK clean. The scoped-review probe again passed 32 candidates, 32 duplicate replays, 32 promotions, 64 current and 64 cross-project checks, nine denied requests, two live credential revocations, 198 audit events and 16 commits per project. Separate raw JSON preserves each run's actual count rather than combining results across builds.

## Twenty-minute integrated strict correction soak

Compiled CLI and source Python SDK of `c87df700f316f233a2307b102d1654dfdbb2f81a`. This actual elapsed synthetic run used strict correction mode, 24 independent topics, nominal 0.5-second pacing and normal worker restarts every approximately 60 seconds. One service stayed continuously running while a separate process was restarted; both shared only a disposable local SQLite database. The strict mode rotates all corrected topics, so its workload is not the same as the earlier baseline's two repeatedly corrected topics.

```sh
python examples/bounded-soak-probe.py --seconds 1200 --interval 0.5 --restart-every 60 --strict
```

| Metric | Observed |
|---|---:|
| Wall elapsed | 1201.06 s |
| Iterations / exact reads | 2,339 / 9,356 |
| Strict corrections / exact replays | 195 / 215 |
| Distinct corrected topics | 24 |
| Normal worker restarts | 19 |
| Final nodes / current / invalidated / edges / commits | 219 / 24 / 195 / 195 / 219 |
| Anchor first / peak sampled RSS (Linux KiB) | 57,304 / 135,228 |
| Highest sampled worker RSS (Linux KiB) | 79,224 |
| Search request elapsed p50 / p95 | 11.005 / 181.265 ms |
| SQLite quick_check / foreign_key_check | ok / empty |

Environment reported Linux x86_64, Node v24.24.0, Python 3.12.16, 9 logical CPUs visible, 10,206,448 KiB total OS-visible memory and no swap; these are host-visible values, not guaranteed isolated allocation (cgroup quota was not visible). Shared concurrent development and another independent soak may overlap. No neural model, actual user data, remote network, Windows machine, isolated benchmark CPU or encrypted DB was used. These are bounded operational observations, not a production SLA, peak throughput, leak proof or a cross-hardware performance claim.

## Twelve-minute hardening candidate strict correction soak

Compiled CLI and source Python SDK of `54823d1b6794330111ea627ed19c7285e06a2241`. This actual elapsed synthetic run used strict correction mode, 24 independent topics, nominal 0.5-second pacing and normal worker restarts every approximately 60 seconds. One service stayed continuously running while a separate process was restarted; both shared only a disposable local SQLite database. The strict mode rotates all corrected topics, so its workload is not the same as the earlier baseline's two repeatedly corrected topics.

```sh
python examples/bounded-soak-probe.py --seconds 720 --interval 0.5 --restart-every 60 --strict
```

| Metric | Observed |
|---|---:|
| Wall elapsed | 721.17 s |
| Iterations / exact reads | 1,375 / 5,500 |
| Strict corrections / exact replays | 115 / 127 |
| Distinct corrected topics | 24 |
| Normal worker restarts | 11 |
| Final nodes / current / invalidated / edges / commits | 139 / 24 / 115 / 115 / 139 |
| Anchor first / peak sampled RSS (Linux KiB) | 57,568 / 90,396 |
| Highest sampled worker RSS (Linux KiB) | 75,776 |
| Search request elapsed p50 / p95 | 17.569 / 322.235 ms |
| SQLite quick_check / foreign_key_check | ok / empty |

Environment reported Linux x86_64, Node v24.24.0, Python 3.12.16, 9 logical CPUs visible, 10,206,448 KiB total OS-visible memory and no swap; these are host-visible values, not guaranteed isolated allocation (cgroup quota was not visible). Shared concurrent development and another independent soak may overlap. No neural model, actual user data, remote network, Windows machine, isolated benchmark CPU or encrypted DB was used. These are bounded operational observations, not a production SLA, peak throughput, leak proof or a cross-hardware performance claim.

## Thirty-minute candidate strict correction soak

Compiled CLI and source Python SDK of `0af4039b72d39449955a33d67bcb1f684316b461`. This actual elapsed synthetic run used strict correction mode, 24 independent topics, nominal 0.5-second pacing and normal worker restarts every approximately 60 seconds. One service stayed continuously running while a separate process was restarted; both shared only a disposable local SQLite database. The strict mode rotates all corrected topics, so its workload is not the same as the earlier baseline's two repeatedly corrected topics.

```sh
python examples/bounded-soak-probe.py --seconds 1800 --interval 0.5 --restart-every 60 --strict
```

| Metric | Observed |
|---|---:|
| Wall elapsed | 1801.30 s |
| Iterations / exact reads | 3,463 / 13,852 |
| Strict corrections / exact replays | 289 / 319 |
| Distinct corrected topics | 24 |
| Normal worker restarts | 29 |
| Final nodes / current / invalidated / edges / commits | 313 / 24 / 289 / 289 / 313 |
| Anchor first / peak sampled RSS (Linux KiB) | 57,536 / 183,988 |
| Highest sampled worker RSS (Linux KiB) | 95,320 |
| Search request elapsed p50 / p95 | 14.361 / 235.582 ms |
| SQLite quick_check / foreign_key_check | ok / empty |

Environment reported Linux x86_64, Node v24.24.0, Python 3.12.16, 9 logical CPUs visible, 10,206,448 KiB total OS-visible memory and no swap; these are host-visible values, not guaranteed isolated allocation (cgroup quota was not visible). Shared concurrent development and another independent soak may overlap. No neural model, actual user data, remote network, Windows machine, isolated benchmark CPU or encrypted DB was used. These are bounded operational observations, not a production SLA, peak throughput, leak proof or a cross-hardware performance claim.

## Fixed-corpus read soak on latest hardening build

Measured from `54823d1b6794330111ea627ed19c7285e06a2241` in an independent checkout after the other sustained probes ended. Started at 2026-12-27 21:32:03 +0800, before CLI startup and the initial 24 fact writes. The measured loop lasted **600.31 seconds** and used one continuously running local service, 24 fixed synthetic topics, two current plus two historical requests per iteration, and nominal half-second pacing. No new fact-write or correction commands were submitted during measurement. Internal query bookkeeping is not asserted byte-identical. No user data or embedding model was used.

```sh
python examples/fixed-corpus-soak-probe.py --seconds 600 --interval 0.5
```

Observed 1,184 rounds, 4,736 exact current/historical ID checks, 24 nodes/24 live/24 commits both before and after, zero invalidated nodes and edges; SQLite quick_check ok / foreign_key_check empty. Search request elapsed p50 9.766ms and p95 173.780ms on this shared cloud run, not a performance guarantee.

| Elapsed (s) | Sampled service RSS (KiB) |
|---:|---:|
| 0.00 | 57,660 |
| 60.31 | 64,524 |
| 120.47 | 74,136 |
| 180.38 | 74,552 |
| 240.35 | 75,288 |
| 300.24 | 76,448 |
| 360.39 | 80,508 |
| 420.50 | 80,692 |
| 480.23 | 87,168 |
| 540.10 | 87,736 |
| 600.31 | 87,840 |

The sampled RSS rose about 29.5 MiB despite a fixed fact count, with a smaller increment in the last two minutes. This shows that growing data volume is not the only possible explanation for warm-process RSS growth. RSS includes the V8 heap, native allocations and allocator retention, among other components; this probe does not isolate them, demonstrate a plateau or prove leak absence/presence. A controlled longer fixed-workload/idle follow-up with heap and GC measurements would be needed to attribute the increase. No VRAM, user Windows hardware or production workload was tested.

## Instrumented memory attribution with matched idle control

Diagnostic runtime exactly `54823d1b6794330111ea627ed19c7285e06a2241`; actual Beijing start 2026-12-27 21:43:57 +0800. This uses two independently started compiled CLI services, each with the same 24 synthetic facts and a distinct disposable database/home, with neural loading disabled. Both are explicitly instrumented for this diagnostic only via `node --expose-gc --require` and an ephemeral preloader. Six query stages of 90 seconds each use the same nominal 0.5-second pacing, four concurrent actual REST queries (two current, two explicit historical); the control receives no queries during the measured loop. At each boundary both processes are sampled before and after two forced GC calls separated by 100ms waits; after the last query stage both services stay idle for 120 seconds and are sampled again. No product code/default GC changes, no heap snapshot, no real data. Full aggregate V8 statistics are retained in the JSON evidence.

```sh
python examples/memory-attribution-probe.py --stages 6 --stage-seconds 90 --idle-seconds 120 --interval .5
```

Observed elapsed 667.463s, 1,044 query rounds, 4,176 exact ID reads, 120.397s final idle+sampling. Both stores remained exactly 24 facts and 24 commits throughout, with zero new fact-write commands; final quick_check ok and foreign_key_check empty.

Post-forced-GC memory samples in MiB (RSS is process resident memory, not GPU VRAM):

| Stage | Query RSS | Query heapUsed | Query heapTotal | Query external | Query arrayBuffers | Idle RSS | Idle heapUsed | Idle heapTotal | Idle external | Idle arrayBuffers |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| baseline | 57.316 | 10.849 | 20.328 | 4.301 | 0.328 | 57.367 | 10.839 | 20.578 | 4.301 | 0.328 |
| query-1 | 81.664 | 12.181 | 15.578 | 4.364 | 0.390 | 52.902 | 10.890 | 13.328 | 4.301 | 0.328 |
| query-2 | 72.367 | 12.101 | 15.078 | 4.364 | 0.390 | 52.902 | 10.893 | 13.328 | 4.301 | 0.328 |
| query-3 | 73.367 | 12.109 | 14.828 | 4.364 | 0.390 | 53.277 | 10.911 | 13.328 | 4.301 | 0.328 |
| query-4 | 73.742 | 12.122 | 15.078 | 4.364 | 0.390 | 53.277 | 10.922 | 13.328 | 4.301 | 0.328 |
| query-5 | 73.617 | 12.134 | 15.078 | 4.364 | 0.390 | 53.277 | 10.924 | 13.328 | 4.301 | 0.328 |
| query-6 | 73.730 | 12.137 | 15.078 | 4.364 | 0.390 | 53.277 | 10.925 | 13.328 | 4.301 | 0.328 |
| final-idle | 69.027 | 12.134 | 14.328 | 4.364 | 0.390 | 53.277 | 10.922 | 13.328 | 4.301 | 0.328 |

Observed query post-GC heapUsed: baseline 10.849 MiB; after first stage 12.181; remaining query stages range 12.101–12.137; final idle 12.134. Idle control baseline 10.839, final idle 10.922 MiB. Query old-space used 7.522 → 7.848 MiB, query V8 code+metadata 2.940 → 3.658 MiB. Query RSS baseline 57.316, peak sampled post-GC 81.664, final idle 69.027 MiB; idle control baseline 57.367, final 53.277 MiB.

Interpretation: the measured fixed workload has an initial post-GC live-heap increase, followed by a narrow band rather than a continuing upward sequence of comparable magnitude; stage 2–6 post-GC heapUsed increased only about 0.036 MiB, below the first-stage value, and final idle retained about 12.134 MiB. Old-space used and external/array-buffer values were also nearly level after the first stage. RSS rose much more than the live JavaScript heap, dropped from 81.664 MiB to approximately 73.7 MiB while queries continued, and fell further to 69.027 MiB after the final idle. These samples do not support a clear sustained live-JS-heap retention trend after warmup under this exact fixed workload. The rise in V8 code+metadata is compatible with warmup/JIT activity but does not establish causation or account for the full RSS difference. Native allocations, OS/allocator retention and unmeasured components may contribute; this diagnostic does not attribute the remaining RSS to a specific mechanism or rule out slower leaks, other code paths, larger corpora or native memory retention. Forced GC alters runtime behavior, so results must not be used as production latency, throughput or memory-limit claims. The control is a matching service without query workload, not a statistical population. No raw heap snapshots were created or uploaded; JSON contains aggregate process and V8 metrics only.
