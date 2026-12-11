import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `webServer` exists because `npm run e2e` used to fail without a separately-started server.
 *
 * The suite needs a server on 3100 and a DEMO corpus. Both were manual steps, and both were
 * undocumented -- so a fresh clone got 17 connection-refused failures, and once the server was up
 * by hand it got 6 visibility failures because nothing had seeded the demo data. Neither failure
 * said anything about the code.
 *
 * THE ENVIRONMENT IS BUILT BY DELETION, NOT BY SETTING EMPTY STRINGS.
 *
 * `getService()` enables the demo corpus when CORTEXDB_PATH is falsy AND CORTEXDB_NAMESPACE is
 * `undefined`. Setting CORTEXDB_NAMESPACE to "" satisfies neither: the value is not undefined, so
 * demo seeding stays off, and the namespace validator rejects an empty string outright -- the
 * server exits before Playwright can even connect, which surfaces as an unrelated connection error.
 * So the inherited variables are filtered out of the child environment instead of being blanked.
 *
 * A fresh demo file isolates writes and rollback tests from a developer’s Inspector database and from prior runs.
 */
function demoEnv(): Record<string, string> {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined) as [string, string][],
  );
  delete inherited.CORTEXDB_PATH;
  delete inherited.CORTEXDB_NAMESPACE;
  delete inherited.CORTEXDB_TENANCY_FILE;
  const directory = mkdtempSync(join(tmpdir(), "cortexdb-inspector-e2e-"));
  const database = join(directory, "demo.db");
  process.once("exit", () => {
    try {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        try { unlinkSync(database + suffix); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      rmdirSync(directory);
    } catch {
      // A failed cleanup must not hide a browser test result.
    }
  });
  return { ...inherited, CORTEXDB_DEMO: "1", CORTEXDB_DEMO_PATH: database };
}

export default defineConfig({
  testDir: "./e2e",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "off",
    screenshot: "off",
    viewport: { width: 1440, height: 900 },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run start",
    url: "http://127.0.0.1:3100",
    reuseExistingServer: false,
    timeout: 120_000,
    env: demoEnv(),
  },
});
