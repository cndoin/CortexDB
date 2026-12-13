#!/usr/bin/env node
/**
 * Post-compile step for the CLI bundle.
 *
 * WHY THIS EXISTS. TypeScript cannot emit `src/cli.ts` as `dist/cli.js` while `src/cli/`
 * also exists: the file and the directory collide, and module resolution picks the file,
 * so `import "./agents.js"` inside it fails to find `src/cli/agents.ts`. The implementation
 * therefore lives at `src/cli/main.ts`, and the published entry is `src/cli-entry.ts`.
 *
 * `rootDir: "src"` then emits that as `dist/cli-entry.js`, which is not the path
 * `package.json` advertises. Rather than inventing a second tsconfig or a bundler for one
 * file, this copies it. The copy is byte-identical and the shebang is already in the source.
 *
 * It also verifies that the files the installer points agents at actually exist. A `bin`
 * entry that resolves to nothing is the failure mode that produces a config referencing a
 * missing server, which an agent reports as "MCP server failed to start" with no further
 * detail.
 */
import { chmodSync, copyFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const dist = join(root, "dist");

const source = join(dist, "cli-entry.js");
const target = join(dist, "cli.js");

if (!existsSync(source)) {
  console.error(`error: ${source} is missing; run \`tsc -p tsconfig.cli.json\` first`);
  process.exit(1);
}

copyFileSync(source, target);

// The shebang is preserved by the copy, but the executable bit is not on POSIX.
if (process.platform !== "win32") {
  chmodSync(target, 0o755);
}

const required = [
  join(dist, "sdk", "stdio.js"),
  join(dist, "sdk", "stdio.d.ts"),
  target,
  join(dist, "cli", "main.js"),
  join(dist, "cli", "agents.js"),
  join(dist, "cli", "config-writer.js"),
  join(dist, "cli", "rules.js"),
  join(dist, "mcp", "server.js"),
  join(dist, "ingest", "rich-worker.js"),
];

let missing = 0;
for (const file of required) {
  if (!existsSync(file)) {
    console.error(`error: expected build output is missing: ${file}`);
    missing++;
  }
}

if (missing > 0) {
  console.error(
    `${missing} file(s) missing. The installer would emit configs pointing at a server that does not exist.`
  );
  process.exit(1);
}

const kb = (file) => `${(statSync(file).size / 1024).toFixed(1)} KB`;
console.log(`built ${target} (${kb(target)})`);
console.log(`verified ${required.length} build artifacts`);
