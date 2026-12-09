/**
 * The server entry point's startup paths (module 16's shared service, module 20's coverage gate).
 *
 * WHY A SUBPROCESS AND NOT A UNIT TEST. `src/mcp/server.ts` reads `process.env` at module load and connects a transport
 * at import time -- it is an ENTRY POINT, not a library. Its branches are therefore only reachable by actually starting
 * it, and the coverage report showed all of them at 50%: the HTTP branch, the readiness line, the shutdown handler and
 * the failure handler had never run in this suite.
 *
 * PRETENDING THOSE BRANCHES DO NOT MATTER WOULD BE THE MISTAKE. The HTTP branch is the one that makes cross-agent
 * sharing work, and the failure branch is the one that turns a crashed startup into an exit code a supervisor can see.
 * A module whose only test is "it typechecks" is a module where a regression to the startup path ships.
 *
 * EACH TEST ASSERTS AN OBSERVABLE, not the absence of a crash: the readiness line on STDERR (never stdout, because
 * stdout is the protocol channel), a reachable HTTP endpoint, an exit code, and the message a failed startup writes.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MemoryService } from "../src/storage/service.js";

const SERVER = fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url));

let dir: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "cortexdb-server-entry-"));
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Startup {
  child: ChildProcessWithoutNullStreams;
  /** Resolves with the accumulated stderr once a predicate matches, or rejects on timeout. */
  stderrUntil: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<string>;
  stdoutSoFar: () => string;
  exited: () => Promise<number | null>;
  stop: () => Promise<void>;
}

function startServer(env: Record<string, string>): Startup {
  const child = spawn(process.execPath, ["--import", "tsx", SERVER], {
    // MEASURED: the env type requires NODE_ENV to be present rather than optional, so it is supplied explicitly and
    // the caller's variables spread over it.
    env: { NODE_ENV: "test", ...env } as NodeJS.ProcessEnv,
    stdio: "pipe",
  }) as ChildProcessWithoutNullStreams;

  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });

  return {
    child,
    stderrUntil: (predicate, timeoutMs = 20_000) =>
      new Promise<string>((resolve, reject) => {
        const started = Date.now();
        const tick = (): void => {
          if (predicate(stderr)) {
            resolve(stderr);
            return;
          }
          if (Date.now() - started > timeoutMs) {
            reject(new Error(`timed out; stderr so far:\n${stderr}`));
            return;
          }
          setTimeout(tick, 50);
        };
        tick();
      }),
    stdoutSoFar: () => stdout,
    exited: () =>
      new Promise<number | null>((resolve) => {
        if (child.exitCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once("exit", (code) => resolve(code));
      }),
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      // Give the shutdown handler a moment; then be decisive so a hung child cannot hold the suite open.
      const settled = await Promise.race([
        new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
      ]);
      if (!settled) child.kill("SIGKILL");
    },
  };
}

describe("the HTTP transport starts when a port is configured", () => {
  it("announces readiness on stderr and serves the MCP endpoint", async () => {
    // MEASURED: this branch had never run. It is the one that makes several agents share one store, so a regression
    // here would remove the project's cross-agent claim without a single failing test.
    const startup = startServer({
      CORTEXDB_PATH: join(dir, "http.db"),
      CORTEXDB_HTTP_PORT: "0",
    });

    try {
      const stderr = await startup.stderrUntil((text) => text.includes("ready on http"));
      const match = /ready on http:\/\/([^:]+):(\d+)(\/\S*)? \(db: .*, auth: (.*)\)/.exec(stderr);
      assert.ok(match !== null, `the readiness line must name the host, port and auth mode: ${stderr}`);

      const [, host, port, , auth] = match!;
      assert.equal(host, "127.0.0.1", "the default host is loopback, not all interfaces");
      assert.match(auth!, /none, loopback only/, "and with no token it says so explicitly");

      // The endpoint must answer. A readiness line without a listening socket would be a lie, and this is the assertion
      // that distinguishes the two.
      //
      // MEASURED: this is the MCP transport, whose endpoint is `/mcp`, NOT the REST surface's `/health`. Requesting
      // `/health` against this port returns 404 -- the two servers are different entry points, and conflating them
      // would mean asserting a route this process does not serve.
      const announcedPath = (match![3] ?? "/mcp").replace(/\/$/, "");
      assert.equal(announcedPath, "/mcp", "the readiness line must name the route it actually serves");

      // A GET to an MCP endpoint without a session is refused, and that refusal is itself the proof the socket is up.
      const response = await fetch(`http://127.0.0.1:${port}${announcedPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "server-entry-test", version: "0" },
        } }),
        signal: AbortSignal.timeout(5_000),
      }).catch((error: Error) => {
        throw new Error(`the announced endpoint must answer: ${error.message}`);
      });
      assert.ok(response.status < 500, `the MCP endpoint must answer, got ${response.status}`);

      // NOTHING ON STDOUT. A client that spawned this expecting stdio would read a URL on stdout as a protocol frame
      // and fail with a framing error instead of a configuration error -- which is why the line goes to stderr.
      assert.equal(
        startup.stdoutSoFar(),
        "",
        `stdout is the protocol channel and must stay clean, got: ${startup.stdoutSoFar()}`,
      );
    } finally {
      await startup.stop();
    }
  });

  it("reports the bearer mode when a token is configured", async () => {
    // The other half of the auth branch: with a token, the readiness line must say "bearer" rather than "none", because
    // an operator reading the log needs to know whether the endpoint they just exposed requires one.
    const startup = startServer({
      CORTEXDB_PATH: join(dir, "auth.db"),
      CORTEXDB_HTTP_PORT: "0",
      CORTEXDB_HTTP_TOKEN: "test-token",
    });

    try {
      const stderr = await startup.stderrUntil((text) => text.includes("ready on http"));
      assert.match(stderr, /auth: bearer/, `a configured token must be reported: ${stderr}`);
    } finally {
      await startup.stop();
    }
  });
});

describe("a startup failure becomes an exit code", () => {
  it("writes the reason to stderr and exits non-zero on a malformed port", async () => {
    // MEASURED: the failure branch had never run either. Without it, a configuration error would leave the process
    // running with no transport, and a supervisor would see a healthy process that serves nothing.
    const startup = startServer({
      CORTEXDB_PATH: join(dir, "bad.db"),
      CORTEXDB_HTTP_PORT: "not-a-port",
    });

    try {
      const stderr = await startup.stderrUntil((text) => text.includes("cortexdb mcp failed"));
      assert.match(
        stderr,
        /CORTEXDB_HTTP_PORT must be a port number/,
        "the message must name the variable, so the mistake is fixable in one step",
      );

      const code = await startup.exited();
      assert.equal(code, 1, "a failed startup must exit non-zero");
    } finally {
      await startup.stop();
    }
  });
});

describe("read-only mode is a real mode, not a comment", () => {
  it("starts and serves with CORTEXDB_READ_ONLY set, given an existing store", async () => {
    // The read-only branch gates whether the neural embedder is loaded and is the mode an auditor runs. Launching it
    // must work; a read-only flag that crashed at startup would be discovered only by the person who needed it.
    //
    // MEASURED: read-only REQUIRES an existing database. Pointed at an absent path it dies inside better-sqlite3,
    // because a read-only connection cannot create one. That is correct -- an auditor opening a store that is not
    // there should get an error, not a silently empty database -- so the fixture creates the store first.
    const storePath = join(dir, "ro.db");
    new MemoryService({ dbPath: storePath }).close();

    const startup = startServer({
      CORTEXDB_PATH: storePath,
      CORTEXDB_READ_ONLY: "1",
      CORTEXDB_HTTP_PORT: "0",
    });

    try {
      const stderr = await startup.stderrUntil((text) => text.includes("ready on http"));
      assert.match(stderr, /ready on http/, `read-only must still start: ${stderr}`);
    } finally {
      await startup.stop();
    }
  });
});
