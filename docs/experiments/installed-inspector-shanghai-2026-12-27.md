# Final installed Inspector: Shanghai time-zone cold/warm smoke

A separate full-package recheck after the [earlier installed Inspector experiment](installed-inspector-browser-2026-12-27.md). Fresh source archive **28eee7be849f16e5b9caf564021626be532d5029** plus compiled runtime from **f923e3a45ea47f8b24b7299463583ad155fcfd15**. A commit comparison confirmed no intervening application/runtime source, manifest/lock, Next configuration or proxy changes. This is evidence for those exact runtime inputs, not a later untested candidate or a published release.

## Fresh package and first-use latency

- Ordinary complete package `@cndoin/cortexdb@2.0.0-beta.1`, packed with no `.next` files: **17,330,173 bytes**, 525 archive entries. SHA-256: `b00ec17ef7878db4f290d3f55d794a76e7bf7354d566e5a2f6d849f8514f6cd2`.
- Isolated Linux x86_64 consumer, Node 24.24.0, npm 11.21.3, Next.js 16.5.0, actual bundled Chromium 158.0.8127.0. No dependency symlink or prebuilt Next application.
- Fresh `npm ci --offline --ignore-scripts --omit=dev`, using a consumer lock derived from the existing compatible full source lock and the fresh tarball integrity. The first attempt used a pack-only cache, so npm returned `ENOTCACHED` before installing; a copied, previously validated dependency cache then installed 218 packages in 43 seconds. Installed dependency apparent size before build: 1,124,763,577 bytes. This is cache-only time, not online installation time.
- Explicit `--asia-shanghai` browser context; real local API/server, isolated HOME, no model or user DB/config.
- One uninterrupted measured cold→warm CLI/browser run succeeded on the first browser attempt at 22:01:49 UTC+08:00, including all assertions.

| Observation | Result |
|---|---:|
| Fresh CLI startup to root HTTP 200, including local build | 136.305 s |
| Cold webpack compile / Next TypeScript verification | 52 s / 40 s |
| Cold Next static generation / start ready | 0.532 s / 0.328 s |
| First actual Overview browser navigation | 1.493 s |
| Warm CLI restart to root HTTP 200, same build | 1.767 s |
| Warm Next start ready / Overview browser navigation | 0.297 s / 1.786 s |

The second launch did not rebuild and retained the identical BUILD_ID. The cold startup coexisted with independent diagnostics on the same environment, so this single measured cold latency is not an isolated benchmark or a guarantee that cold launch regressed versus the earlier result.

## Real ledger, time zone and browser checks

The installed MemoryService generated 72 committed synthetic ledger entries and 885 actual operations. Only the fixture producer's clock was overridden; the API used real time. The independent expected ledger matched the installed API:

| Range | Commits | Operations | Hour-grid cells | Distribution cells |
|---|---:|---:|---:|---:|
| 7 days | 16 | 247 | 168 | 49 |
| 30 days | 72 | 885 | 720 | 210 |

With the operating browser emulating Asia/Shanghai, the harness selected the real nonzero UTC hour `hour-cell-2-16`. It independently computed the local display with UTC+8, tested actual next-day rollover, checked exact accessibility text and values, and refetched the live API without rebucketing:

- UTC start: **2026-11-30 16:00 UTC**
- Local auxiliary start: **2026-12-01 00:00 UTC+08:00**
- Exact selected bucket: **1 commit, 4 ledger operations**
- All 7/30 UTC totals and selected UTC bucket remained identical.

The same browser run also verified actual light/dark page repaint, persisted theme after reload, shared nonzero semantic hue, exact value accessible-name stability, empty-cell theme repaint, 390px mobile containment, invalid CLI port/missing database argument, both real API invalid-range errors, and explicit error/recovery after one synthetic browser-side HTTP 503. Computed contrast: body light 13.98:1 / dark 14.11:1; active cell 5.05:1; empty cell light 7.42:1 / dark 9.34:1. The warm restart revalidated the actual API and Overview; final real CLI `db-check` succeeded. Zero uncaught browser page errors, remote browser requests and model calls.

The full unsanitized path-bearing logs and temporary synthetic database are not included. The result is preserved in [installed-inspector-shanghai-results.json](installed-inspector-shanghai-results.json). Five synthetic screenshots were generated and the local selected-hour screenshot visually inspected:

| Capture | SHA-256 |
|---|---|
| `installed-light-7d.png` | `c43b6db1bc2369102decd6aa6ef19da58cfcbf53b7699761aad478426b0f84e6` |
| `installed-dark-7d.png` | `52e86c7fe79758dfb31e5038ef5ae70402d94b6f57ed6bc5416c8a421fbf9e3c` |
| `installed-dark-30d.png` | `b71987ac092f2fc7784ea9ea742c44af6c3303a9132d16ba933ecbb769f5a9c2` |
| `installed-mobile-30d.png` | `13f8cc1fe168651dff7124bdeeb1b0e88261275adec31d8090106e6827470982` |
| `installed-shanghai-selected-hour.png` | `5ffc1040fb85b678ccdf228a174bb3b9c3b664a5d80eafd53cf779e4ecca21ae` |

## Reproduce and boundaries

Use the same full package as the prior experiment, in a disposable consumer with a verified local Chromium binary. The separate test harness requires Playwright as a test dependency; the package's normal runtime is unchanged. In a clean package without a prior build:

```sh
node scripts/smoke-installed-ui-browser.mjs \
  "$SCRATCH/consumer/node_modules/@cndoin/cortexdb" "$CHROMIUM_BINARY" \
  "$SCRATCH/new-shanghai-evidence" --asia-shanghai
```

The new switch is opt-in, leaves older smoke behavior unchanged, and works with `--warm-only` for a previously built disposable installation. Both browser contexts use the selected zone; the demonstrated explicit midnight-crossing selection is on the first browser context. No production scale, online installation, lifecycle scripts, Windows/macOS, other real native clients, daylight-saving zones, global read-only install prefix, or later UI candidate is claimed tested by this probe.
