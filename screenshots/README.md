# Inspector screenshots (2026-12-28)

**Studio 2.0.0** · [Current gallery](../docs/studio.zh-CN.md) · [Screenshots](../docs/images/studio/) · [Migration](../docs/device-migration.md). Reproduce from an isolated demo server with `node scripts/capture-studio.mjs 3334`. This script verifies demo mode before seeding synthetic records and writing the gallery. The Inspector captures below retain their original dates.
These seven screenshots replace the former horizontal-navigation screenshots with captures of the production Inspector's actual sidebar workspace. They were captured from the built Inspector at baseline commit `0e83b8fe65f7cfd622b75ebab632fbce2c2dade9`, using Chromium 158, 1600×1200, dark theme, a fresh isolated **synthetic** demo database, and real UI operations. They do not contain user data.
- Graph / multihop: real retrieved ranked memories; the stale fact is omitted and the replacement is found. The iteration diagnostic is not proof of semantic accuracy.
- Context: real compiled context with 240 estimated-token budget.
- Timeline and commits: real demo records and history.
- Benchmark: archived measured report, not a new performance measurement.
- Verifier: real rule evaluation on input text only; no SQL command was executed.
- [SHA-256 checksums](SHA256SUMS.txt)
- [Dense heatmap gallery and earlier captures](../docs/inspector-ux-principles.md)
