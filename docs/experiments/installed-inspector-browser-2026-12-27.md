# Installed Inspector: cold build, warm restart and browser smoke

This separate installation experiment covers the full package candidate `e5e78b34a6a90082219843f7cf85aa105322e9a6`, using compiled runtime from `c955c8bc7fa78eaaa5ebc8c06fa341e35537949e`. The commit comparison showed no difference in runtime source, app source, package manifest/lock, Next configuration or proxy. The later differences were documentation, evidence and experiment/test scripts. This is not the headless package experiment, not a new release, and not a test of a subsequent UI revision.

## Artifact and environment

- Fresh archive + compiled `dist` packed with npm; verified .next absent from each fresh consumer.
- Tarball: 17,329,207 bytes (~16.53 MiB), 524 included files; SHA-256 `cd115906c0490d9923bb9f2e74f118d1d033626a8d5ebebd4dc0e6d91b669d26`.
- Linux x86_64; Node 24.24.0, npm 11.21.3, Next.js 16.5.0, local bundled Chromium 158.0.8127.0. The browser driver was an external test dependency, not installed as a runtime dependency of the package.
- Two independent local consumers were freshly installed from this exact tarball: npm reported 218 packages, 39 s and 40 s, respectively, using pre-existing local dependency tarballs and a consumer lock derived from the full source lock and new tarball integrity. Both used `npm ci --offline --ignore-scripts --omit=dev`. No dependency symlink, global install, real profile or cloud/model service was used.
- Installed dependency apparent bytes before building: 1,124,761,326 (~1.05 GiB, ~1.2 GiB allocated). This is not an online installation time or unrestricted lifecycle-install validation.
- Verified presence of 11 installed UI/runtime files, including `dist/cli.js`, storage service, app page and both activity heatmap/distribution components and API routes, Next config, proxy and tsconfig.

## Cold and warm startup measurements, separately

| Observation | Result |
|---|---:|
| Cold actual CLI `ui --db ... --port ...` to first HTTP 200 (second fresh consumer) | **99.592 s** |
| Cold webpack compile | 29.8 s |
| Cold Next TypeScript check | 35.3 s |
| Cold static generation (Next report) | 0.411 s |
| Cold Next start ready (Next report) | 0.301 s |
| Earlier warm start, before correcting a browser fixture assertion | 2.918 s to HTTP 200 |
| Final completed warm-browser run: first startup | **1.670 s** to HTTP 200 |
| Final completed warm-browser run: second startup | **1.241 s** to HTTP 200 |
| Browser navigation through loaded Overview grid/distribution on final warm starts | 3.224 s / 2.112 s |

Cold means the installed package had no pre-existing `.next/BUILD_ID`, and the actual CLI invoked Next's full production build. Warm means the same installed package from that successful second cold build, not a separately prebuilt package. The final two warm launches did not rebuild and retained the same BUILD_ID. Browser navigation timing is measured from navigation, separately from CLI startup; it is not included in the cold HTTP measurement.

The first cold attempt also completed its Next build (webpack 36.4 s, TypeScript 33.0 s, Next ready 1.762 s), real root/API checks passed, but the system Chromium wrapper referred to a missing executable. That run had no valid browser result and no retained exact elapsed-to-HTTP measurement. The second fresh installation used the verified bundled Chromium and produced the 99.592-second cold checkpoint plus the real light/dark/30-day screenshots, but the harness incorrectly selected an empty level-1 bucket under the logarithmic scale. The following warm continuation verified HTTP and screenshots but incorrectly assumed nonzero spectral colors change between themes; they are deliberately shared. The final corrected warm continuation selected an existing nonzero cell, measured the actual page/empty-cell theme repaint and contrast, and verified the shared nonzero hue and exact values. It passed all checks. The two earlier incorrect browser assertions and the system-browser absence were recorded rather than counted as successful full smoke runs. No third cold build was attempted.

## Actual browser and API evidence

Synthetic records only: 72 real committed ledger entries, 885 real stored ledger operations, produced through the installed MemoryService with a simulated clock in the fixture producer. The Inspector itself uses the real current time. The API counts matched the independent seeded ledger:

| Scope | Commits | Operations | Hour-grid cells | Distribution cells |
|---|---:|---:|---:|---:|
| 7 days | 16 | 247 | 168 | 49 |
| 30 days | 72 | 885 | 720 | 210 |

The final warm run directly navigated the installed Overview in Chromium and selected 7/30 days and operation count, using the actual installed API (no mocked ledger totals). It verified:

- Light/dark theme changes the actual page surface/text colors; theme persists on reload.
- Computed page-text contrast: light 13.98:1, dark 14.11:1. A real nonzero blue activity cell intentionally retained its spectral color in both themes and measured 5.05:1 contrast; the empty cell repainted, with 7.42:1 light / 9.34:1 dark contrast. The selected active cell's numeric text and accessible name stayed identical.
- 390px mobile page had no horizontal page overflow.
- Invalid CLI port and missing DB value were refused; invalid real heatmap/distribution API range returned HTTP 400.
- A deliberately injected browser-side heatmap HTTP 503 appeared as an error (not an empty grid), and removing the fault then refreshing restored the actual 720-cell grid. This fault-injection check is distinct from the real API ledger checks.
- No uncaught browser page errors, no page requests to a remote origin, no model calls; installed CLI `db-check` passed after the final warm run.
- The raw timing/count/color results appear in [installed-inspector-browser-results.json](installed-inspector-browser-results.json). No database, personal configuration, or raw path-bearing log is included.

Four actual viewport captures were produced from that final installed-package browser run (synthetic fixture only), with these hashes:

| Capture filename | SHA-256 |
|---|---|
| `installed-light-7d.png` | `dff62a5eafb1495848a8aed8966c3f996f52ad875375da6c1b26378f68ac4795` |
| `installed-dark-7d.png` | `25d8ed1985a766cf034c155def6ffe0d1df16e08638f7ca16f1bbf243db3d0ec` |
| `installed-dark-30d.png` | `b71987ac092f2fc7784ea9ea742c44af6c3303a9132d16ba933ecbb769f5a9c2` |
| `installed-mobile-30d.png` | `158a6f2bd0592c68406d9b6336851429a8829c46920d6298dc9056b93bc1d704` |

The installed screenshots remain separate runtime artifacts; the main Inspector visual showcase is documented separately. The 30-day page has an internal scrollable region, so a viewport capture is not a claim that all 30 rows are visible simultaneously.

## Reproduce

Build the exact full source, create a fresh local tarball/consumer using the ordinary full package, then run the external browser harness with an already available Chromium executable. No real DB/model/account is required. The evidence destination must be a new directory. The test retains generated first-use build output in the disposable installed package and removes its test database/profile.

```sh
npm run build:cli
npm pack --ignore-scripts --pack-destination "$SCRATCH"
npm install --prefix "$SCRATCH/consumer" --ignore-scripts "$SCRATCH"/cndoin-cortexdb-2.0.0-beta.1.tgz
node scripts/smoke-installed-ui-browser.mjs \
  "$SCRATCH/consumer/node_modules/@cndoin/cortexdb" "$CHROMIUM_BINARY" "$SCRATCH/cold-browser-evidence"

# If a host browser/test-fixture problem occurs after a successful cold build,
# preserve its checkpoint and re-test the same built package without rebuilding:
node scripts/smoke-installed-ui-browser.mjs \
  "$SCRATCH/consumer/node_modules/@cndoin/cortexdb" "$CHROMIUM_BINARY" "$SCRATCH/warm-browser-evidence" --warm-only
```

The installed experiment here used a preseeded offline lock instead of the ordinary online `npm install` shown above; the installation procedure and limits are recorded in the [installed agent smoke note](../installed-agent-smoke.md). The browser binary was obtained from the already verified local browser bundle; the runner sets its library search directory. The smoke script uses Linux/POSIX child-process-group cleanup.

## Limits and user-facing implication

The full Inspector is functional after fresh installation on this Linux host, but the initial CLI start really does build the application locally and can take roughly 1–2 minutes here. A subsequent start reuses that build and took roughly 1–2 seconds to HTTP. This is a measured local observation, not a guaranteed cold/warm duration for Windows, macOS, slower disks or internet installation. Actual Windows UI first launch, global read-only prefix, encrypted-file/native GPU paths, user database, online npm lifecycle/dependency resolution, browser-specific packet capture, performance at production workload and later UI candidates were not tested by this probe. The normal full package remains unchanged; the package-level first-use build cost is a useful target for future launch guidance or a separately verified prebuilt distribution.
