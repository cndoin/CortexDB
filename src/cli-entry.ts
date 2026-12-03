#!/usr/bin/env node
/**
 * The published `bin` entry.
 *
 * It exists so the package exposes `dist/cli.js` -- the path `package.json` advertises and
 * the one people type when they run `node dist/cli.js`. The implementation lives in
 * `dist/cli/main.js`, because `src/cli.ts` and the `src/cli/` directory cannot coexist:
 * TypeScript resolves `./agents.js` against the FILE first and then fails, which produced a
 * wall of "Cannot find module" errors that had nothing to do with the imports being wrong.
 *
 * Keeping this wrapper instead of renaming everything means the published path stays stable
 * regardless of how the implementation is laid out internally.
 */
import { run } from "./cli/main.js";

run(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
  );
  process.exit(1);
});
