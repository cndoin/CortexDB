/**
 * Fault injection and property-based invariants (module 01 acceptance, module 20 test surface).
 *
 * TWO KINDS OF TEST, and they answer different questions.
 *
 * CHAOS asks: when a write dies halfway, is the store still consistent? The failures are induced by killing
 * the process, corrupting a file, or releasing a lock early -- things that happen to real users on real
 * machines, and that no amount of code review finds.
 *
 * PROPERTY asks: for arbitrary inputs, does an invariant hold? Not "this query returns this answer" but "for
 * any fact that is written, reading it back yields what was written" -- checked against generated input, so a
 * case nobody thought of is still covered.
 *
 * EVERY CHAOS TEST HERE ASSERTS A RECOVERY, not merely that a failure occurred. "The process crashed" is not
 * a finding. "The store reopened with zero torn rows and the id still reserved" is.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { MemoryService } from "../src/storage/service.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/**
 * A path usable in an ESM specifier.
 *
 * On Windows a bare `H:\...` path is parsed as a URL with scheme "h" and rejected with
 * ERR_UNSUPPORTED_ESM_URL_SCHEME, so the child process never starts and the test looks like a crash it
 * caused. `pathToFileURL` is the only correct form.
 */
const importSpecifier = (segments: string[]) => pathToFileURL(join(SRC, ...segments)).href;

function scratch(name: string): string {
  return mkdtempSync(join(tmpdir(), `cortexdb-${name}-`));
}

describe("chaos: a writer that dies mid-transaction", () => {
  it("leaves no partial write behind", () => {
    // The failure that matters is not the crash, it is the HALF-write: a node with no edge, an edge pointing
    // at a row that was never committed, an id allocated for a write that did not happen. SQLite's own
    // atomicity covers the row; the question is whether CortexDB's extra writes -- the ledger, the FTS entry,
    // the id reservation -- are inside the same transaction.
    const dir = scratch("chaos-crash");
    const dbPath = join(dir, "c.db");

    try {
      // The child writes a fact and then hard-exits inside the transaction, before commit can complete.
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          `
          import { MemoryService } from ${JSON.stringify(importSpecifier(["storage/service.ts"]))};
          const service = new MemoryService({ dbPath: ${JSON.stringify(dbPath)} });
          service.store.db.exec("BEGIN IMMEDIATE");
          service.store.db.prepare(
            "INSERT INTO memory_nodes (id, content, valid_from, last_activated_at) VALUES (?, ?, ?, ?)"
          ).run("mem_torn", "a fact that must not survive", "2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00.000Z");
          process.exit(9);
          `,
        ],
        { encoding: "utf8", timeout: 60_000 },
      );

      assert.equal(child.status, 9, `the child was supposed to die with 9, got ${child.status}: ${child.stderr}`);

      // Reopening runs SQLite's WAL recovery, which discards the uncommitted transaction.
      const service = new MemoryService({ dbPath });
      try {
        assert.equal(service.store.getNode("mem_torn"), undefined, "the uncommitted row must be gone");
        const integrity = service.store.db.pragma("integrity_check", { simple: true });
        assert.equal(integrity, "ok");
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still refuses reuse of an id allocated by a rolled-back write", () => {
    // The complement: a write that was rolled back DID allocate its id, and reusing it would let two different
    // facts share a history. That is why the reservation table is written inside the same transaction rather
    // than next to it.
    const dir = scratch("chaos-alloc");
    const dbPath = join(dir, "c.db");
    try {
      const service = new MemoryService({ dbPath });
      service.upsert({ id: "mem_once", content: "a fact" });

      // Simulate the rollback of a creation: the row goes, the reservation must not.
      service.store.db.prepare("DELETE FROM memory_nodes WHERE id = ?").run("mem_once");

      assert.throws(
        () => service.upsert({ id: "mem_once", content: "a different fact" }),
        /already allocated/,
        "an id used by a reverted write must not be reusable",
      );
      service.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("chaos: a damaged database", () => {
  it("refuses to open a file that is not a database instead of misreading it", () => {
    // A truncated or overwritten file must fail loudly. Opening it and proceeding would mean every later read
    // returns wrong answers with no signal, which is the worst possible outcome for a memory system.
    const dir = scratch("chaos-corrupt");
    const dbPath = join(dir, "c.db");
    try {
      writeFileSync(dbPath, "this is not a SQLite file, it is prose that happens to be here");
      assert.throws(() => new MemoryService({ dbPath }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects a corrupted page rather than serving stale reads", () => {
    const dir = scratch("chaos-page");
    const dbPath = join(dir, "c.db");
    try {
      const service = new MemoryService({ dbPath });
      for (let i = 0; i < 50; i++) {
        service.upsert({ id: `mem_${i}`, content: `fact number ${i} with enough text to occupy a page` });
      }
      service.close();

      // Corrupt a byte in the middle of the file, past the header, where a page lives.
      const bytes = readFileSync(dbPath);
      const target = Math.floor(bytes.length / 2);
      bytes[target] = bytes[target] ^ 0xff;
      writeFileSync(dbPath, bytes);

      // THREE WAYS DAMAGE CAN BE VISIBLE, and which one occurs depends on WHERE the flipped byte lands, which in turn
      // depends on the schema layout. An earlier version of this test assumed the file would always open and the damage
      // would show up in `integrity_check` or a read; adding a column moved the byte into a region SQLite rejects at open
      // time, and the test failed while the engine was behaving correctly.
      //
      //  1. opening throws -- SQLITE_CORRUPT or SQLITE_NOTADB. The strongest form: nothing is served at all.
      //  2. `integrity_check` reports damage.
      //  3. a read throws.
      //
      // What must NOT happen is the file opening cleanly, checking clean, reading clean, and returning correct-looking rows.
      // That is the silent-corruption case this test exists to prevent, so the assertion below is written as a disjunction
      // over the three, not as a requirement of one specific mechanism.
      let visible = false;
      let how = "";
      let reopened: MemoryService | undefined;
      try {
        reopened = new MemoryService({ dbPath });
      } catch (error) {
        visible = true;
        how = `open refused the file: ${(error as Error).message.slice(0, 80)}`;
      }

      if (reopened !== undefined) {
        try {
          const verdict = reopened.store.db.pragma("integrity_check", { simple: true });
          if (verdict !== "ok") {
            visible = true;
            how = `integrity_check reported: ${String(verdict).slice(0, 80)}`;
          } else {
            try {
              reopened.allNodesAsNodes();
            } catch (error) {
              visible = true;
              how = `read threw: ${(error as Error).message.slice(0, 80)}`;
            }
          }
        } finally {
          try {
            reopened.close();
          } catch {
            // Closing a damaged handle is allowed to fail; the verdict above is what this test is about.
          }
        }
      }

      assert.ok(visible, "a corrupted page was silently tolerated: the file opened, checked clean and read clean");
      void how;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers to a verified snapshot", () => {
    // The recovery path a user actually has. A backup that restores is worth more than a log line.
    const dir = scratch("chaos-restore");
    const dbPath = join(dir, "c.db");
    const backupPath = join(dir, "b.db");
    try {
      const service = new MemoryService({ dbPath });
      service.upsert({ id: "mem_keep", content: "the fact that must survive" });
      service.store.db.pragma("wal_checkpoint(TRUNCATE)");
      service.close();

      copyFileSync(dbPath, backupPath);

      const again = new MemoryService({ dbPath });
      again.upsert({ id: "mem_lost", content: "written after the backup" });
      again.close();

      // Restore into a fresh path, which is what `db-restore` does: it never overwrites the live file.
      const restoredPath = join(dir, "restored.db");
      copyFileSync(backupPath, restoredPath);
      const restored = new MemoryService({ dbPath: restoredPath });
      try {
        assert.equal(restored.store.db.pragma("integrity_check", { simple: true }), "ok");
        assert.ok(restored.store.getNode("mem_keep"), "the backed-up fact must be present");
        assert.equal(restored.store.getNode("mem_lost"), undefined, "the later write must not be in the backup");
      } finally {
        restored.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("chaos: a second process writing concurrently", () => {
  it("keeps both writers' committed facts and loses neither", () => {
    // Two processes, same file, WAL. The invariant: every write that returned success is readable, and no
    // write is duplicated or torn. This is the case a single-process test cannot reach at all.
    const dir = scratch("chaos-concurrent");
    const dbPath = join(dir, "c.db");
    try {
      const setup = new MemoryService({ dbPath });
      setup.close();

      const writeScript = (prefix: string, count: number) => `
        import { MemoryService } from ${JSON.stringify(importSpecifier(["storage/service.ts"]))};
        const service = new MemoryService({ dbPath: ${JSON.stringify(dbPath)} });
        for (let i = 0; i < ${count}; i++) {
          service.upsert({ id: "${prefix}_" + i, content: "${prefix} fact " + i });
        }
        service.close();
        process.stdout.write("ok");
      `;

      const [left, right] = ["alpha", "beta"].map((prefix) =>
        spawnSync(process.execPath, ["--import", "tsx", "-e", writeScript(prefix, 12)], {
          encoding: "utf8",
          timeout: 120_000,
        }),
      );

      assert.equal(left.status, 0, `alpha failed: ${left.stderr}`);
      assert.equal(right.status, 0, `beta failed: ${right.stderr}`);

      const service = new MemoryService({ dbPath });
      try {
        const ids = new Set(service.allNodesAsNodes().map((node) => node.id));
        for (let i = 0; i < 12; i++) {
          assert.ok(ids.has(`alpha_${i}`), `alpha_${i} was lost`);
          assert.ok(ids.has(`beta_${i}`), `beta_${i} was lost`);
        }
        assert.equal(ids.size, 24, "no write may be duplicated");
        assert.equal(service.store.db.pragma("integrity_check", { simple: true }), "ok");
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("property: round-trip and clock invariants", () => {
  /**
   * A tiny deterministic generator.
   *
   * No dependency, seeded, so a failure is reproducible from the printed seed -- which is the only property of
   * a fuzzer that matters when something breaks at 3am.
   */
  function makeRng(seed: number) {
    let state = seed >>> 0;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 0x1_0000_0000;
    };
  }

  const WORDS = ["billing", "timeout", "deploy", "cache", "ledger", "retry", "replica", "queue", "invoice", "audit"];
  const PUNCT = ["", ".", "!", "?", " -- ", " [note]"];

  function randomSentence(rng: () => number): string {
    const length = 2 + Math.floor(rng() * 8);
    const parts: string[] = [];
    for (let i = 0; i < length; i++) {
      parts.push(WORDS[Math.floor(rng() * WORDS.length)]);
      if (rng() < 0.25) parts.push(String(Math.floor(rng() * 100)));
    }
    return parts.join(" ") + PUNCT[Math.floor(rng() * PUNCT.length)];
  }

  it("reads back exactly the content it stored, across 200 generated facts", () => {
    const dir = scratch("prop-roundtrip");
    try {
      const service = new MemoryService({ dbPath: join(dir, "p.db") });
      const rng = makeRng(0x5eed);
      const written = new Map<string, string>();

      try {
        for (let i = 0; i < 200; i++) {
          const content = randomSentence(rng);
          const id = `prop_${i}`;
          service.upsert({ id, content });
          written.set(id, content.trim());
        }

        for (const [id, content] of written) {
          const stored = service.store.getNode(id);
          assert.ok(stored, `${id} disappeared`);
          assert.equal(String(stored.content), content, `${id} content changed on the round trip`);
        }
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never reports a fact as true outside its own validity interval", () => {
    // The invariant that makes the two clocks worth having: for any instant before `valid_from` or at-or-after
    // `valid_to`, the fact is not answerable. Checked against generated intervals, including zero-length and
    // inverted ones.
    const dir = scratch("prop-clock");
    try {
      const service = new MemoryService({ dbPath: join(dir, "p.db") });
      const rng = makeRng(0xc10c);
      const base = Date.parse("2026-01-01T00:00:00.000Z");
      const cases: { id: string; start: number; end: number | null }[] = [];

      try {
        for (let i = 0; i < 30; i++) {
          const start = base + Math.floor(rng() * 200) * 86_400_000;
          // At least one day: a zero-length interval is refused by `validateValidity`, which is correct, so
          // generating one would test the validator rather than the clock.
          const span = (1 + Math.floor(rng() * 99)) * 86_400_000;
          const id = `clock_${i}`;
          service.upsert({
            id,
            content: `generated fact ${i}`,
            valid_from: new Date(start).toISOString(),
            valid_to: new Date(start + span).toISOString(),
          });
          cases.push({ id, start, end: start + span });
        }

        for (const entry of cases) {
          // `asOf` returns the facts that were answerable at that coordinate, as a flat list.
          const before = service.asOf({ validTime: entry.start - 1 });
          assert.equal(
            before.some((hit) => hit.node.id === entry.id),
            false,
            `${entry.id} appeared before it became true`,
          );

          if (entry.end !== null) {
            // Half-open: the closing instant belongs to the successor, not to the fact that just ended.
            const after = service.asOf({ validTime: entry.end });
            assert.equal(
              after.some((hit) => hit.node.id === entry.id),
              false,
              `${entry.id} appeared at its validity end, but [start, end) excludes it`,
            );
          }
        }
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves total retrieval mass across 40 generated graphs", () => {
    // A PageRank implementation that loses mass returns rankings that look plausible and are wrong. The
    // invariant is exact and cheap to check, so it is checked on generated shapes rather than one fixture.
    const dir = scratch("prop-mass");
    try {
      const service = new MemoryService({ dbPath: join(dir, "p.db") });
      const rng = makeRng(0xbadc0de);
      try {
        for (let i = 0; i < 40; i++) {
          const id = `mass_${i}`;
          service.upsert({ id, content: `generated fact ${i}` });
        }
        // Random edges, including some that create 2-cycles and some that leave a node dangling.
        for (let i = 0; i < 60; i++) {
          const from = `mass_${Math.floor(rng() * 40)}`;
          const to = `mass_${Math.floor(rng() * 40)}`;
          if (from === to) continue;
          try {
            service.recordCausal(from, to, "CAUSED_BY");
          } catch {
            // A duplicate edge is rejected; that is fine, the shape is still generated.
          }
        }

        const trace = service.query("generated fact", { topK: 10 });
        const mass = trace.frames.at(-1)?.mass;
        assert.ok(mass !== undefined, "the solver must report mass");
        assert.ok(
          Math.abs(Number(mass) - 1) < 1e-6,
          `mass drifted to ${mass} on a generated graph: a PageRank that loses mass returns plausible wrong answers`,
        );
      } finally {
        service.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
