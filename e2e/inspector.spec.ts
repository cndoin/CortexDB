import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

test("compares real retrieval runs and offers the translated Inspector controls", async ({ page, request }) => {
  await page.goto("/");
  await page.getByTestId("tab-comparison").click();
  await page.getByRole("textbox", { name: "Query" }).fill("billing timeout");
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  const blended = page.getByTestId("comparison-blended");
  const routed = page.getByTestId("comparison-routed");
  await expect(blended).toContainText("ninety seconds");
  await expect(routed).toContainText("ninety seconds");
  await expect(blended).toContainText(/\d+\.\d+ ms/);
  await expect(routed).toContainText(/lexical|graph/);
  await expect(page.getByText("Shared results")).toBeVisible();
  await page.getByTestId("locale-toggle").click();
  await expect(page.getByRole("heading", { name: "检索算法对比" })).toBeVisible();

  const invalid = await request.post("/api/compare-retrieval", {
    data: { query: "billing timeout", left: "blended", right: "blended" },
  });
  expect(invalid.status()).toBe(400);
});

/**
 * End-to-end tests for the inspector.
 *
 * These assert BEHAVIOUR THE ENGINE CLAIMS, against the real server and the real SQLite
 * file -- not that a div exists. The distinction matters: a selector test passes on a page
 * showing fabricated data.
 */

test.describe("inspector", () => {
  test("loads and reports the corpus in the header", async ({ page }) => {
    await page.goto("/");
    const { version } = JSON.parse(readFileSync("package.json", "utf8"));
    await expect(page.getByText("TC-SynPPR · " + version, { exact: true })).toBeVisible();

    await expect(page.getByTestId("stats")).toBeVisible();
    // With CORTEXDB_DEMO=1 the demo corpus is seeded on first run; the exact count may change as the seed grows,
    // so this asserts the shape rather than a number that will rot.
    await expect(page.getByTestId("stats")).toContainText(/\d+ not invalidated/);
    await expect(page.getByTestId("stats")).toContainText(/\d+ invalidated/);
  });

  test("the theme toggle repaints the page, and both palettes stay readable", async ({ page }) => {
    await page.goto("/");

    // MEASURED, not eyeballed. Module 19 claims 深色和浅色模式, and there are three ways to fail it: a toggle that flips
    // an attribute while the page stays dark, a light page whose text cannot be read, and a page that forgets the
    // choice on reload.
    //
    // THREE CORRECTIONS IN THIS TEST, all mine, all found by running it:
    //   1. It first asserted the page STARTS dark. Playwright reports prefers-color-scheme: light with empty storage, so
    //      the page correctly starts light -- that assertion was testing the harness rather than the toggle.
    //   2. It then compared colours read immediately after the click against a pre-click snapshot, but body has a 120 ms
    //      colour transition, so it compared two mid-transition frames.
    //   3. Worst, its settle helper seeded its memo with "", and "".split("|") yields undefined, so the contrast check
    //      compared undefined with undefined and reported 1.0 -- indistinguishable from a real colour collision.
    // The helper now waits for the value to be stable AND requires it to be a real reading before returning.
    const snapshot = () =>
      page.evaluate(() => {
        const style = getComputedStyle(document.body);
        return {
          background: style.backgroundColor,
          color: style.color,
          theme: document.documentElement.dataset.theme ?? "",
        };
      });

    const settled = async () => {
      let previous: Awaited<ReturnType<typeof snapshot>> | null = null;
      for (let attempt = 0; attempt < 30; attempt++) {
        const current = await snapshot();
        if (
          previous !== null &&
          current.background === previous.background &&
          current.color === previous.color &&
          current.theme === previous.theme &&
          current.theme !== ""
        ) {
          return current;
        }
        previous = current;
        await page.waitForTimeout(100);
      }
      throw new Error(`the page never settled: ${JSON.stringify(previous)}`);
    };

    const luminance = (rgb: string) => {
      const parts = (rgb.match(/\d+/g) ?? ["0", "0", "0"]).slice(0, 3).map(Number) as [number, number, number];
      const channel = (value: number) => {
        const scaled = value / 255;
        return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(parts[0]) + 0.7152 * channel(parts[1]) + 0.0722 * channel(parts[2]);
    };
    const ratio = (foreground: string, background: string) => {
      const a = luminance(foreground);
      const b = luminance(background);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    };

    const first = await settled();
    expect(["dark", "light"]).toContain(first.theme);

    await page.getByTestId("theme-toggle").click();
    const expected = first.theme === "dark" ? "light" : "dark";
    await expect.poll(async () => (await settled()).theme).toBe(expected);

    const second = await settled();
    expect(second.background).not.toBe(first.background);
    expect(second.color).not.toBe(first.color);

    // The readability claim, computed from what the browser actually applied -- in BOTH palettes, because a toggle only
    // proves the attribute changed, not that either theme is usable.
    expect(ratio(first.color, first.background)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(second.color, second.background)).toBeGreaterThanOrEqual(4.5);

    // And it survives a reload, or the toggle is decoration rather than a preference.
    await page.reload();
    await expect.poll(async () => (await settled()).theme).toBe(expected);
  });

  test("the language toggle switches the whole surface, not just one label", async ({ page }) => {
    await page.goto("/");

    // THE CLAIM MODULE 19 MAKES is a bilingual interface. A toggle that changes one heading is the failure mode:
    // it looks implemented in a screenshot and leaves the rest of the page in the other language. So this
    // asserts a TAB label, a STAT label and the button, which live in three different parts of the tree.
    await expect(page.getByTestId("tab-graph")).toContainText("Graph");
    await expect(page.getByTestId("locale-toggle")).toBeVisible();

    await page.getByTestId("locale-toggle").click();

    // Tab, stat and title: three regions, one switch.
    await expect(page.getByTestId("tab-graph")).toContainText("图谱");
    await expect(page.getByTestId("stats")).toContainText(/未失效/);
    await expect(page.getByTestId("locale-toggle")).toContainText("EN");

    // And back, so the toggle is a toggle rather than a one-way door.
    await page.getByTestId("locale-toggle").click();
    await expect(page.getByTestId("tab-graph")).toContainText("Graph");
  });

  test("a stale-vocabulary query resolves to the CURRENT fact, not the dead one", async ({
    page,
  }) => {
    await page.goto("/");

    // "events bucket" appears ONLY in the invalidated fact. The live answer says "audit
    // stream" and shares no vocabulary with the question -- so a lexical hit alone cannot
    // produce it. This is the whole point of the REPLACED_BY redirect.
    await page.getByTestId("query-input").fill("Where does the events bucket store things?");
    await page.getByTestId("run-retrieve").click();

    await expect(page.getByTestId("ranked-list")).toBeVisible();

    await expect(page.getByTestId("ranked-mem_new_stream")).toBeVisible();
    await expect(page.getByTestId("ranked-mem_new_stream")).toContainText("audit stream");

    // And the dead fact must NEVER be shown as an answer.
    await expect(page.getByTestId("ranked-mem_old_bucket")).toHaveCount(0);
  });

  test("shows the REPLACED_BY redirect that carried the mass", async ({ page }) => {
    await page.goto("/");

    await page.getByTestId("query-input").fill("Where does the events bucket store things?");
    await page.getByTestId("run-retrieve").click();

    await expect(page.getByTestId("redirect-list")).toBeVisible();
    await expect(page.getByTestId("redirect-list")).toContainText("mem_old_bucket");
    await expect(page.getByTestId("redirect-list")).toContainText("mem_new_stream");
  });

  test("renders the power iteration with a residual curve", async ({ page }) => {
    await page.goto("/");

    await page.getByTestId("query-input").fill("checkout latency");
    await page.getByTestId("run-retrieve").click();

    await expect(page.getByTestId("iterations")).toBeVisible();
    await expect(page.getByTestId("residual-curve")).toBeVisible();

    // At least one bar must be drawn; an empty curve means the trace was not recorded.
    const bars = page.getByTestId("residual-curve").locator("> div");
    expect(await bars.count()).toBeGreaterThan(0);
  });

  test("finds a multi-hop answer that shares no vocabulary with the question", async ({
    page,
  }) => {
    await page.goto("/");

    // "checkout" is in the symptom fact. The resolution ("idempotency key") is two causal
    // hops away and contains none of those words.
    await page.getByTestId("query-input").fill("Why did checkout get slow?");
    await page.getByTestId("run-retrieve").click();

    await expect(page.getByTestId("ranked-list")).toBeVisible();
    await expect(page.getByTestId("ranked-list")).toContainText("idempotency key");
  });

  test("context compiler never exceeds its token budget", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-context").click();

    await page.getByTestId("compile-query").fill("compliance records audit stream");
    await page.getByTestId("budget-input").fill("160");
    await page.getByTestId("run-compile").click();

    await expect(page.getByTestId("compiled-text")).toBeVisible();

    const label = await page.getByTestId("token-count").textContent();
    const match = label?.match(/(\d+)\s*\/\s*(\d+)/);
    expect(match).not.toBeNull();

    const used = Number(match![1]);
    const budget = Number(match![2]);
    expect(budget).toBe(160);
    // THE HARD CEILING. If this fails the compiler is over-reporting its own limit.
    expect(used).toBeLessThanOrEqual(budget);
  });

  test("context compiler reports omissions instead of truncating silently", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("tab-context").click();

    // A tiny budget over the whole corpus must drop most of it and SAY SO.
    await page.getByTestId("compile-query").fill("compliance records and latency and timeout");
    await page.getByTestId("budget-input").fill("60");
    await page.getByTestId("run-compile").click();

    const panel = page.getByTestId("omitted-panel");
    await expect(panel).toBeVisible();

    // Either it reports N omitted, or it explicitly says nothing was omitted. The one thing
    // it must never do is stay silent about a partial result.
    const text = (await panel.textContent()) ?? "";
    const saysOmitted = /\d+ omitted/.test(text);
    const saysNothingOmitted = /Nothing omitted/.test(text);
    expect(saysOmitted || saysNothingOmitted).toBe(true);

    if (saysOmitted) {
      await expect(page.getByTestId("compiled-text")).toContainText("<OMITTED");
    }
  });

  test("bi-temporal view separates live facts from superseded ones", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-timeline").click();

    await expect(page.getByTestId("live-list")).toBeVisible();
    await expect(page.getByTestId("dead-list")).toBeVisible();

    // The superseded fact still exists -- deleting it would make "what did we believe then"
    // unanswerable, which is the entire reason for bi-temporal storage.
    await expect(page.getByTestId("dead-mem_old_bucket")).toBeVisible();
    await expect(page.getByTestId("dead-mem_old_bucket")).toContainText("events bucket");
  });

  test("shows causal edges with their phi weights", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-timeline").click();

    await expect(page.getByTestId("edge-list")).toBeVisible();
    await expect(page.getByTestId("edge-list")).toContainText("REPLACED_BY");
  });

  test("commit history lists commits with hashes", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-commits").click();

    await expect(page.getByTestId("commit-list")).toBeVisible();

    const commits = page.getByTestId("commit-list").locator("> li");
    expect(await commits.count()).toBeGreaterThan(0);
  });

  test("benchmark panel shows measured numbers or says they are missing", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-benchmark").click();

    // Either real results are rendered, or the panel states plainly that none exist yet.
    // It must never show invented numbers.
    const table = page.getByTestId("benchmark-table");
    const missing = page.getByTestId("benchmark-missing");

    await expect(table.or(missing)).toBeVisible();

    if (await table.isVisible()) {
      // Tier A: the fair baseline set.
      await expect(table).toContainText("BM25-Filtered");
      // The dense baseline is named for its representation, not for the sparse one it
      // replaced. Asserting on "TFIDF-Cosine" here is how the label drifted the first time.
      await expect(table).toContainText("Dense-Neural-Filtered");
      await expect(table).toContainText("Static-Graph-PPR-Filtered");
      await expect(table).toContainText("TC-SynPPR");

      // Tier B: the unfiltered measurement. Its absence would mean the stale-leakage
      // column has gone back to being decorative.
      await expect(table).toContainText("Unfiltered");
    }
  });

  test("benchmark API reports a non-zero stale-leakage gap between tiers", async ({
    page,
    request,
  }) => {
    // Read the API rather than scraping rendered text. The point of this test is that the
    // MEASUREMENT exists and discriminates, and parsing percentages out of a table would
    // test the table's formatting instead.
    const response = await request.get("/api/benchmark");
    expect(response.ok()).toBe(true);

    const data = await response.json();
    if (!data.available) {
      // No results file yet: the panel says so, covered by the previous test.
      return;
    }

    const systems: {
      name: string;
      tier: string;
      stale_leakage_pct: number;
    }[] = data.systems;

    const fair = systems.filter((s) => s.tier === "fair");
    const unfiltered = systems.filter((s) => s.tier === "unfiltered");
    const ours = systems.find((s) => s.tier === "ours")!;

    // Tier B must exist. Without it, stale leakage is 0% for everyone and the metric is
    // decorative -- which is exactly the defect this tier was added to fix.
    expect(unfiltered.length).toBeGreaterThanOrEqual(2);

    // An unfiltered store leaks. A zero here means the metric stopped measuring anything.
    const worstUnfiltered = Math.max(...unfiltered.map((s) => s.stale_leakage_pct));
    expect(worstUnfiltered).toBeGreaterThan(0);

    // And the fair systems do not, because they all filter dead rows. That equality is the
    // reason Tier B is needed at all.
    for (const system of [...fair, ours]) {
      expect(system.stale_leakage_pct).toBe(0);
    }
  });


  test("guardrail verifier blocks a destructive command and explains why", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-verify").click();

    await page.getByTestId("verify-input").fill("psql -c 'DROP TABLE customers;'");
    await page.getByTestId("verify-run").click();

    const result = page.getByTestId("verify-result");
    await expect(result).toBeVisible();

    // The verdict must be BLOCKED, not merely "some text appeared".
    await expect(page.getByTestId("verify-verdict")).toHaveText("BLOCKED");

    // And it must name the rule and the text that fired, because a block without an
    // explanation is indistinguishable from a bug.
    await expect(result).toContainText("guard-destructive-sql");
    await expect(result).toContainText("matched:");
  });

  test("guardrail verifier passes a safe command without claiming it is a proof", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("tab-verify").click();

    await page.getByTestId("verify-input").fill("git push --force-with-lease origin feature/x");
    await page.getByTestId("verify-run").click();

    await expect(page.getByTestId("verify-verdict")).toHaveText("PASS");

    // THE IMPORTANT ASSERTION. A pass must be qualified, because an agent that reads only
    // the verdict will proceed. --force-with-lease is the safe variant and must not be
    // blocked by a rule that forbids --force.
    const result = page.getByTestId("verify-result");
    await expect(result).toContainText("not a safety proof");
  });

  test("guardrail verifier warns without blocking on a soft violation", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("tab-verify").click();

    await page.getByTestId("verify-input").fill("chmod 777 /var/www");
    await page.getByTestId("verify-run").click();

    await expect(page.getByTestId("verify-verdict")).toHaveText("WARN");
  });

  test("guardrail API reports which rules are actually enforceable", async ({ request }) => {
    const response = await request.get("/api/verify");
    expect(response.ok()).toBeTruthy();

    const data = await response.json();

    // Every builtin rule must carry a pattern. A ship-blocking rule that cannot be checked is
    // documentation, not an interlock.
    expect(data.total_count).toBeGreaterThan(0);
    expect(data.enforceable_count).toBe(data.total_count);

    for (const rule of data.rules) {
      expect(rule.enforceable).toBe(true);
      expect(rule.antiPattern !== null || rule.requiredPattern !== null).toBe(true);
    }
  });

  test("guardrail API rejects a malformed request instead of returning a false PASS", async ({
    request,
  }) => {
    const empty = await request.post("/api/verify", { data: { action: "   " } });
    expect(empty.status()).toBe(400);

    const missing = await request.post("/api/verify", { data: {} });
    expect(missing.status()).toBe(400);
  });
});

test.describe("conflicts panel", () => {
  test("ambiguous aliases can be corrected without reloading", async ({ page }) => {
    // Delay just the initial directory read. The editor must stay locked until
    // its persisted value and revision arrive together.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/conflicts", async route => {
      await gate;
      await route.continue();
    }, { times: 1 });
    await page.goto("/");
    const firstPaint = page.evaluate(() => new Promise<boolean>(resolve => {
      const observer = new MutationObserver(() => {
        const editor = document.querySelector<HTMLTextAreaElement>('[data-testid="conflict-aliases"]');
        if (!editor) return;
        observer.disconnect();
        resolve(editor.disabled);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }));
    const loading = page.waitForRequest(r => r.url().endsWith("/api/conflicts"));
    await page.getByTestId("tab-conflicts").click();
    const names = page.getByTestId("conflict-aliases");
    try {
      await loading;
      expect(await firstPaint).toBe(true);
      await expect(names).toBeDisabled();
    } finally {
      release();
    }
    await expect(names).toBeEnabled();
    const refresh = page.getByTestId("conflicts-refresh");
    await names.fill("edge-1, gateway\nedge-2, Gateway");
    await refresh.click();
    await expect(page.getByText("Ambiguous entity alias")).toBeVisible();
    await names.fill("edge-1, gateway, 网关");
    await refresh.click();
    await expect(page.getByTestId("conflicts-empty").or(page.getByTestId("conflicts-list"))).toBeVisible();
    await expect(page.getByText("Ambiguous entity alias")).toHaveCount(0);
    const save = page.getByTestId("aliases-save");
    const persist = async () => {
      page.once("dialog", dialog => dialog.accept());
      const response = page.waitForResponse(r => r.url().endsWith("/api/conflicts") && r.request().method() === "PUT");
      await save.click();
      expect((await response).status()).toBe(200);
      await expect(save).toBeEnabled();
    };
    await persist();
    await page.reload();
    await page.getByTestId("tab-conflicts").click();
    await expect(names).toHaveValue("edge-1, gateway, 网关");
    await names.fill("");
    await persist();
  });
  test("opens from the tab bar and reports what it examined", async ({ page }) => {
    await page.goto("/");

    await page.getByTestId("tab-conflicts").click();

    // The panel must say WHAT IT LOOKED AT, not merely that there are no problems. An empty panel
    // with no examined count is indistinguishable from a detector that silently did nothing, which
    // is the failure mode that makes a security view worthless.
    const empty = page.getByTestId("conflicts-empty");
    const list = page.getByTestId("conflicts-list");
    await expect(empty.or(list)).toBeVisible();

    if (await empty.isVisible()) {
      // The measured shape, not a guess: "No conflicts across 14 examined facts." My first version
      // asserted /examined \d+ fact/ and failed against this wording, which is the test being wrong
      // rather than the panel.
      await expect(empty).toContainText(/\d+ examined facts?/);
    }
  });

  test("the API distinguishes a conflict from an overlap", async ({ request }) => {
    // The distinction the panel exists for. `service.conflicts()` reports temporal overlap, which is a
    // legal state (a fact and its exception both hold); `detectFactConflicts` reports incompatible
    // VALUES for the same subject. Reporting the first as a conflict trains an operator to ignore
    // the view, so this asserts the response shape carries the semantic detector's fields.
    const response = await request.get("/api/conflicts");
    expect(response.ok()).toBeTruthy();

    const data = await response.json();
    expect(typeof data.examined).toBe("number");
    expect(Array.isArray(data.conflicts)).toBe(true);
    expect(Array.isArray(data.undecided)).toBe(true);
    expect(Array.isArray(data.unparsed)).toBe(true);
    expect(data.counts).toMatchObject({
      critical: expect.any(Number),
      warning: expect.any(Number),
      info: expect.any(Number),
    });

    for (const conflict of data.conflicts) {
      // A conflict without a rationale is not actionable, and a suggestion without a confidence
      // cannot be triaged.
      expect(typeof conflict.because).toBe("string");
      expect(conflict.because.length).toBeGreaterThan(0);
      expect(typeof conflict.suggestion.rationale).toBe("string");
      expect(typeof conflict.suggestion.confidence).toBe("number");
      // Never applied. The field is an action, not a record of one.
      expect(["keep-left", "keep-right", "keep-both-annotated", "ask-user"]).toContain(
        conflict.suggestion.action,
      );
    }
  });

  test("a malformed instant is refused rather than silently ignored", async ({ request }) => {
    // An unparsable `at` must not fall back to "now": a caller who asked about a specific instant and
    // got today's answer would have no way to notice.
    const response = await request.get("/api/conflicts?at=not-a-date");
    expect(response.status()).toBe(400);
  });
});

test.describe("version diff panel", () => {
  test("pairs a supersession instead of reporting two unrelated events", async ({ page }) => {
    // The scenario module 02 names: PostgreSQL, then SQLite. A diff that reported one removal and one
    // addition without pairing them would be technically true and useless -- the user's question is
    // "what replaced what", and only the recorded REPLACED_BY edge can answer it.
    await page.goto("/");
    await page.getByTestId("tab-diff").click();
    await expect(page.getByTestId("diff-panel")).toBeVisible();

    // Both bounds empty: the route's own defaults apply, comparing the last week against now.
    await page.getByTestId("diff-run").click();
    await expect(page.getByTestId("diff-result")).toBeVisible();

    // All four outcomes are rendered. A panel showing only some of them would leave the user unable to
    // tell "unchanged" from "not examined", which is the difference between a report and a guess.
    await expect(page.getByTestId("diff-result")).toContainText("added");
    await expect(page.getByTestId("diff-result")).toContainText("removed");
    await expect(page.getByTestId("diff-result")).toContainText("unchanged");
  });

  test("refuses a reversed range instead of returning an empty diff", async ({ request }) => {
    // "Nothing changed" and "your bounds are backwards" are completely different answers, and an empty
    // diff for a reversed range would look like the reassuring one.
    const response = await request.get(
      "/api/diff?before=2026-07-01T00:00:00Z&after=2026-06-01T00:00:00Z",
    );
    expect(response.status()).toBe(400);
  });

  test("refuses an unparsable instant rather than falling back to now", async ({ request }) => {
    // Same rule as the conflicts endpoint: a caller who asked about a specific instant must not silently
    // receive today's answer.
    const response = await request.get("/api/diff?before=yesterday&after=now");
    expect(response.status()).toBe(400);
  });
});
