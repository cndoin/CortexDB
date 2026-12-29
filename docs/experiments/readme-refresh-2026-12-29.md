# README screenshot and documentation refresh — 2026-12-29

## Provenance

These captures were taken in actual Chromium from the production Inspector built by the **installed** `acabc72d3e6b0f0a06d07f711d944cd8bcdcd6e1` package (tree `0fd4af06e334888250aab4a05400bca035a369cf`, tar SHA-256 `e0ec5756974409f9a532c541b1ff9033472ec0a44d1a72113ddaa07700d2033a`). A disposable home, synthetic SQLite memory and synthetic Agent profiles were used. No real user data, credentials or external model calls were involved. The screenshots are not mock-ups; the visible status and preview came from the actual local API. Pixel content is unchanged apart from bottom cropping to natural card boundaries. No configuration apply was made in the preview capture.

The database contained 475 records (472 non-invalidated, 3 invalidated), 11 links and 359 persisted commits; SQLite `quick_check` returned OK. The displayed 7-day activity window contained 348 commits, 465 record operations and 77 active hours. Commit/operation counts are not tool invocations, model calls or user engagement.

| Capture | Actual view | Final pixels | SHA-256 |
|---|---|---|---|
| [overview-dark](../images/inspector-2026-12-29/overview-dark.png) | Actual installed production Inspector: 475 synthetic records, 472 non-invalidated, 3 invalidated, 11 edges, 359 persisted commits; seven-day heatmap: 348 commits, 465 record operations, 77 active hours. Relative scale, UTC/local time. | 1600×1360 | `c397302529dc3e04201435c02962391db3d03c94a55137eba662a538304a9bab` |
| [overview-light](../images/inspector-2026-12-29/overview-light.png) | Actual installed production Inspector: 475 synthetic records, 472 non-invalidated, 3 invalidated, 11 edges, 359 persisted commits; seven-day heatmap: 348 commits, 465 record operations, 77 active hours. Relative scale, UTC/local time. | 1600×1360 | `88dbbbb38f33a009f1cbc314180679e7b7dc21cf957f783cce6297e690144fe1` |
| [graph-light](../images/inspector-2026-12-29/graph-light.png) | Actual graph explorer over synthetic billing correction chain: selected current record, causal and replacement edges, invalidated historic records. | 1600×1140 | `a1c67ef15e683dff8e584a7abc9b1a01e3b7f5ff676f6e71c97441640550a037` |
| [agent-groups-light](../images/inspector-2026-12-29/agent-groups-light.png) | Actual local manager connected to disposable synthetic CLI configs: Codex belongs to two groups, Claude currently belongs to film-project, another join is draft. Manual DeepSeek export is planned, not installed. | 1600×1155 | `64fb9e54bba9514167f7b7e0244b5222252de6a9e5688f24712d04814e828b39` |
| [agent-preview-light](../images/inspector-2026-12-29/agent-preview-light.png) | Actual authenticated preview against synthetic native configs; no apply performed, confirmation remains unchecked. | 1600×708 | `f77fdf8b4e168def2944b0a062dccaa6d9da0eba8fe2b8da4a0c3a0274bb7a05` |

The independent 600-second exact installed-package stress and platform gates are recorded in [PR #4](https://github.com/cndoin/CortexDB/pull/4) and its [raw stability report](https://github.com/cndoin/CortexDB/pull/4#issuecomment-8175783505). These are separate measurements; neither the screenshot nor the soak implies a signed-in Agent selected the correct memory namespace by itself.

The English and Chinese landing pages separate the public beta.3 from the unreleased, tested development candidate, retain the historical benchmark tables and link the older detailed technical narrative as archival references. The old 2026-12-28 images and the mobile group interface fixture remain available, but are not presented as new live screenshots.
