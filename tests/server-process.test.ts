/**
 * The server entrypoint, measured as a real child process.
 *
 * WHY THIS IS A PROCESS TEST AND NOT A UNIT TEST. `src/mcp/server.ts` opens a database at import time, registers signal handlers,
 * and calls `process.exit`. A test that imported it would do all of that to the test runner itself. The only way to observe its
 * lifecycle is to spawn it.
 *
 * WHAT THIS FILE RECORDS, AND ONE CORRECTION. Last round I reported "SIGTERM leaves the process killed rather than exiting
 * cleanly" as a defect in this server's shutdown handler, and wrote a fix that restructured that handler around
 * `process.exit(0)`. The fix changed nothing -- the process was still reported as `signal=SIGTERM` -- so I measured a baseline:
 * a bare Node process whose ONLY content is `process.on("SIGTERM", () => { console.error("HANDLER RAN"); process.exit(0); })`.
 * It was also killed by the signal, and its handler printed nothing.
 *
 * That is a PLATFORM FACT, not a defect here: on Windows `child.kill("SIGTERM")` terminates the process without running
 * JavaScript signal handlers. The original shutdown code was correct, and the fix was reverted rather than kept -- a change made
 * to satisfy a misdiagnosis is worse than no change, because it would be read later as deliberate.
 *
 * So this test asserts what is actually true and portable:
 *   - the process starts, announces on STDERR (never stdout, which is the protocol channel), and answers HTTP;
 *   - a SIGKILL stops it;
 *   - on POSIX it also exits 0 on SIGTERM, and on Windows that is reported as an expectation that does not apply.
 *
 * The last point is stated rather than skipped. A test that silently skipped on Windows would let a real POSIX regression through
 * unnoticed on the one platform where the signal is honoured.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ENTRYPOINT = join(process.cwd(), "dist", "mcp", "server.js");
const isWindows = process.platform === "win32";

interface Started {
  child: ReturnType<typeof spawn>;
  stderr: () => string;
}

/**
 * Spawn the built server with an ephemeral HTTP port, and wait until it announces itself.
 *
 * MEASURED DEFECT IN MY FIRST VERSION. The wait loop resolved `false` after 15 seconds, and the assertion then failed with a
 * helpful message -- but the CHILD WAS NEVER KILLED. With `dist/` absent the child could not start, no announcement arrived, and
 * the test process hung indefinitely holding a live child handle. A failing assertion that leaves a process running is worse than
 * a hang, because the runner reports neither.
 *
 * So the child is killed on every failure path here, and the readiness wait is bounded by an explicit timer rather than only by
 * polling a string.
 */
async function startServer(extraEnv: Record<string, string> = {}): Promise<Started> {
  assert.ok(
    existsSync(ENTRYPOINT),
    `${ENTRYPOINT} does not exist. This test needs the built entrypoint: run \`npm run build:cli\` first. Failing here rather ` +
      "than skipping keeps the lifecycle untested from becoming invisible.",
  );

  const child = spawn(process.execPath, [ENTRYPOINT], {
    env: {
      ...process.env,
      CORTEXDB_HTTP_PORT: "0",
      CORTEXDB_HTTP_TOKEN: "process-test",
      CORTEXDB_PATH: ":memory:",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const ready = await new Promise<boolean>((resolve) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (stderr.includes("ready on")) {
        clearInterval(poll);
        resolve(true);
      } else if (Date.now() - started > 15_000) {
        clearInterval(poll);
        resolve(false);
      }
    }, 50);
  });

  if (!ready) {
    // THE FIX. Kill before failing, so a failed start cannot leave a live child behind.
    child.kill("SIGKILL");
    await exitWithin(child, 5_000);
    assert.fail(`the server never announced itself; stderr was: ${stderr}`);
  }
  return { child, stderr: () => stderr };
}

/** Wait for exit, or report that it is still running. */
async function exitWithin(child: ReturnType<typeof spawn>, ms: number): Promise<string> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return `code=${child.exitCode} signal=${child.signalCode}`;
  }
  return new Promise((resolve) => {
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve(`code=${code} signal=${signal}`);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve("STILL RUNNING");
    }, ms);
    child.once("exit", onExit);
  });
}

describe("the server entrypoint as a real process", () => {
  it("announces itself on STDERR, never on STDOUT", async () => {
    // A chatty stdout corrupts the MCP protocol stream, which is why diagnostics go to stderr. Asserted because it is the one
    // mistake that turns every client into a framing error rather than a clear failure.
    //
    // MEASURED: this test also spawns its own child (it needs stdout, which `startServer` does not expose), so it carries the
    // same obligation to kill it on every path -- including the readiness timeout, which its first version omitted.
    assert.ok(existsSync(ENTRYPOINT), `${ENTRYPOINT} does not exist; run \`npm run build:cli\` first`);

    let stdout = "";
    const child = spawn(process.execPath, [ENTRYPOINT], {
      env: { ...process.env, CORTEXDB_HTTP_PORT: "0", CORTEXDB_HTTP_TOKEN: "t", CORTEXDB_PATH: ":memory:" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    try {
      const announced = await new Promise<boolean>((resolve) => {
        const started = Date.now();
        const poll = setInterval(() => {
          if (stderr.includes("ready on")) {
            clearInterval(poll);
            resolve(true);
          } else if (Date.now() - started > 15_000) {
            clearInterval(poll);
            resolve(false);
          }
        }, 50);
      });
      assert.ok(announced, `the server never announced itself; stderr was: ${stderr}`);
      assert.equal(stdout, "", `stdout must stay empty for a protocol server, but it carried: ${stdout}`);
      assert.match(stderr, /cortexdb mcp server ready on http:\/\/127\.0\.0\.1:\d+\/mcp/);
      assert.match(stderr, /auth: bearer/, "it must say whether it is authenticated, so an operator can tell");
    } finally {
      child.kill("SIGKILL");
      await exitWithin(child, 5_000);
    }
  });

  it("serves HTTP once it announces itself", async () => {
    // The announcement must not be a lie: a server that prints "ready" before it can accept a connection leaves the caller
    // racing its own start-up.
    const { child, stderr } = await startServer();
    try {
      const url = /ready on (http:\/\/\S+)/.exec(stderr())?.[1];
      assert.ok(url, "the announcement must contain the URL");

      const response = await fetch(url!, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer process-test" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.ok(response.status < 500, `tools/list answered ${response.status}, which looks like a crash`);
    } finally {
      child.kill("SIGKILL");
      await exitWithin(child, 5_000);
    }
  });

  it("stops when killed", async () => {
    // The floor: if SIGKILL did not stop it, nothing after this could be trusted.
    const { child } = await startServer();
    child.kill("SIGKILL");
    const outcome = await exitWithin(child, 8_000);
    assert.notEqual(outcome, "STILL RUNNING", "the process survived SIGKILL");
  });

  it("exits 0 on SIGTERM where the signal is deliverable, and says so where it is not", async () => {
    // THE PLATFORM FACT, recorded instead of assumed.
    //
    // On POSIX a graceful stop must exit 0: a supervisor reads `signal=SIGTERM` as an unclean termination, and an in-flight
    // write can be cut mid-transaction. On Windows `child.kill("SIGTERM")` calls TerminateProcess, so the process is reported as
    // killed and NO JavaScript handler runs -- measured against a bare Node process whose only content was a SIGTERM handler,
    // which was killed the same way and printed nothing.
    //
    // Asserting 0 on Windows would fail for a reason unrelated to this project; skipping silently would hide a real POSIX
    // regression. So Windows asserts the platform fact and POSIX asserts the graceful exit.
    const { child } = await startServer();
    try {
      child.kill("SIGTERM");
      const outcome = await exitWithin(child, 8_000);
      assert.notEqual(outcome, "STILL RUNNING", "the process survived SIGTERM, which is a real hang");
      if (isWindows) {
        assert.match(
          outcome,
          /signal=SIGTERM/,
          `on Windows a SIGTERM is TerminateProcess, so the expected outcome is a signal; got ${outcome}`,
        );
      } else {
        assert.equal(outcome, "code=0 signal=null", `a graceful stop must exit 0; got ${outcome}`);
      }
    } finally {
      if (await exitWithin(child, 100) === "STILL RUNNING") child.kill("SIGKILL");
    }
  });

  it("refuses a bad port with an error, rather than starting on a surprising one", async () => {
    // `CORTEXDB_HTTP_PORT=notaport` must fail loudly. The transport's own helper refuses it; this checks that the ENTRYPOINT
    // reports it, because a thrown error inside `main()` that is swallowed would leave a caller waiting for an announcement.
    const child = spawn(process.execPath, [ENTRYPOINT], {
      env: { ...process.env, CORTEXDB_HTTP_PORT: "notaport", CORTEXDB_PATH: ":memory:" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const outcome = await exitWithin(child, 10_000);
    assert.notEqual(outcome, "STILL RUNNING", "a bad port left the process running instead of failing");
    assert.match(stderr, /CORTEXDB_HTTP_PORT/, `the failure must name the setting; stderr was: ${stderr}`);
  });
});
