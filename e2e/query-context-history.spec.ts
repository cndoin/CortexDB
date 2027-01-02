import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("Inspector waits for input handlers and preserves a draft while the demo loads", async ({ page }) => {
  let hydrate!: () => void;
  let loadDemo!: () => void;
  const scripts = new Promise<void>(resolve => { hydrate = resolve; });
  const inventory = new Promise<void>(resolve => { loadDemo = resolve; });
  await page.route("**/_next/static/**", async route => {
    if (route.request().resourceType() === "script") await scripts;
    await route.continue();
  });
  await page.route("**/api/memories", async route => {
    await inventory;
    await route.continue();
  });
  const query = page.getByTestId("query-input");
  const retrieve = page.getByTestId("run-retrieve");
  try {
    await page.goto("/", { waitUntil: "commit" });
    await expect(query).toBeVisible();
    // The server shell must not accept an edit that React cannot retain.
    expect(await query.isDisabled()).toBe(true);
    await expect(retrieve).toBeDisabled();
    hydrate();
    await query.fill("   ");
    await expect(retrieve).toBeDisabled();
    loadDemo();
    await expect(page.locator("#memory-search .ix-example")).toBeVisible();
    await expect(query).toHaveValue("   ");
    await expect(retrieve).toBeDisabled();
    await query.fill("billing timeout");
    await expect(retrieve).toBeEnabled();
  } finally {
    hydrate();
    loadDemo();
  }
});

test("late demo content cannot insert an example between focus and the first keystroke", async ({ page }) => {
  let loadDemo!: () => void;
  const inventory = new Promise<void>(resolve => { loadDemo = resolve; });
  await page.route("**/api/memories", async route => {
    await inventory;
    await route.continue();
  });
  const query = page.getByTestId("query-input");
  try {
    await page.goto("/");
    await query.click();
    await expect(query).toHaveValue("");
    loadDemo();
    const example = page.locator("#memory-search .ix-example");
    await expect(example).toBeVisible();
    await page.keyboard.insertText("   ");
    expect(await query.inputValue()).toBe("   ");
    await expect(page.getByTestId("run-retrieve")).toBeDisabled();
    await example.click();
    await expect(page.getByTestId("run-retrieve")).toBeEnabled();
  } finally {
    loadDemo();
  }
});

test("retrieval distinguishes pending, draft edits and an empty question", async ({ page }) => {
  await page.goto("/");
  const query = page.getByRole("textbox", { name: "Search memories" });
  const retrieve = page.getByTestId("run-retrieve");
  await query.fill("   ");
  await expect(retrieve).toBeDisabled();
  await query.fill("billing timeout");

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/retrieve", async route => {
    await gate;
    await route.continue();
  }, { times: 1 });
  try {
    await query.press("Enter");
    await expect(page.getByTestId("retrieve-pending")).toBeVisible();
    await page.getByTestId("tab-context").click();
    await expect(page.getByTestId("run-compile")).toBeDisabled();
    await expect(page.getByTestId("run-compile")).toHaveText("Compile");
    await expect(page.getByTestId("compile-pending")).toHaveCount(0);
  } finally {
    release();
  }

  await page.getByTestId("tab-graph").click();
  await expect(page.getByTestId("ranked-list")).toContainText("ninety seconds");
  await expect(page.getByTestId("retrieve-result-summary")).toContainText("billing timeout");
  await query.fill("different draft");
  await expect(page.getByTestId("retrieve-draft-changed")).toBeVisible();
  await expect(page.getByTestId("retrieve-result-summary")).toContainText("billing timeout");
});

test("context validates its budget, labels previous output, and reports copy outcome", async ({ page }) => {
  // Browser-level fault-controlled clipboard, not the host operating system clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as unknown as { copiedContext: string }).copiedContext = text;
        },
      },
    });
  });
  await page.goto("/");
  await page.getByTestId("tab-context").click();
  const query = page.getByRole("textbox", { name: "Context question" });
  const budget = page.getByRole("spinbutton", { name: "Max tokens" });
  const compile = page.getByTestId("run-compile");
  await query.fill("compliance records audit stream");
  for (const value of ["", "0", "-1", "2.5"]) {
    await budget.fill(value);
    await expect(compile).toBeDisabled();
  }
  await budget.fill("200");
  await query.press("Enter");
  const output = page.getByTestId("compiled-text");
  await expect(output).toBeVisible();
  const text = await output.textContent();
  await page.getByTestId("copy-context").click();
  await expect(page.getByTestId("copy-context-feedback")).toHaveText("Copied.");
  expect(await page.evaluate(() => (window as unknown as { copiedContext: string }).copiedContext)).toBe(text);
  await budget.fill("300");
  await expect(page.getByTestId("compile-draft-changed")).toBeVisible();
  await expect(page.getByTestId("copy-context")).toBeDisabled();
  await expect(page.getByTestId("context-result-summary")).toContainText("compliance records audit stream");
});

test("timeline separates current, scheduled, expired, and invalidated versions on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route("**/api/memories", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const fixture = {
      topic: "synthetic timeline", is_guardrail: false, activity: 0,
      valid_from: "2020-01-01T00:00:00.000Z", valid_to: null, recorded_at: "2020-01-01T00:00:00.000Z",
      invalidated_at: null, archived_at: null, current: false, future: false,
    };
    data.nodes.push(
      { ...fixture, id: "future-fixture", content: "Scheduled synthetic memory", valid_from: "2099-01-01T00:00:00.000Z", future: true },
      { ...fixture, id: "expired-fixture", content: "Expired synthetic memory", valid_to: "2021-01-01T00:00:00.000Z" },
      { ...fixture, id: "superseded-fixture", content: "Invalidated synthetic memory", invalidated_at: "2022-01-01T00:00:00.000Z" },
    );
    data.stats.nodes += 3;
    data.stats.live += 2;
    data.stats.invalidated += 1;
    await route.fulfill({ response, json: data });
  });
  await page.goto("/");
  await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-timeline").click();
  const current = page.getByTestId("live-list");
  await expect(current).toBeVisible();
  await expect(current).not.toContainText("Scheduled synthetic memory");
  await expect(current).not.toContainText("Expired synthetic memory");
  await expect(page.getByTestId("future-list")).toContainText("Scheduled synthetic memory");
  await expect(page.getByTestId("expired-list")).toContainText("Expired synthetic memory");
  await expect(page.getByTestId("dead-list")).toContainText("Invalidated synthetic memory");
  await expect(page.getByTestId("future-list").getByRole("button", { name: "Correct" })).toHaveCount(0);
  await expect(page.getByTestId("expired-list").getByRole("button", { name: "Correct" })).toHaveCount(0);
  await expect(page.getByTestId("dead-list").getByRole("button", { name: "Correct" })).toHaveCount(0);
  expect(await page.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("a correction callback invalidates even an earlier in-flight retrieval and locks other correction buttons", async ({ page }) => {
  await page.goto("/");
  let releaseRetrieve!: () => void;
  let releaseCorrection!: () => void;
  const retrievalGate = new Promise<void>(resolve => { releaseRetrieve = resolve; });
  const correctionGate = new Promise<void>(resolve => { releaseCorrection = resolve; });
  await page.route("**/api/retrieve", async route => {
    const response = await route.fetch();
    await retrievalGate;
    await route.fulfill({ response });
  }, { times: 1 });
  // Controlled success callback to exercise UI concurrency without mutating the shared demo corpus.
  await page.route("**/api/memories", async route => {
    if (route.request().method() !== "POST") return route.continue();
    await correctionGate;
    const predecessor=route.request().postDataJSON().id;
    await route.fulfill({ status: 200, json: { id: "corrected-fixture", superseded: [predecessor], replacement_outcomes: [{id:predecessor,status:"superseded"}] } });
  });
  try {
    await page.getByTestId("query-input").fill("billing timeout");
    await page.getByTestId("run-retrieve").click();
    await expect(page.getByTestId("retrieve-pending")).toBeVisible();
    await page.getByTestId("tab-timeline").click();
    const buttons = page.getByTestId("live-list").getByRole("button", { name: "Correct" });
    await buttons.first().click();
    await page.getByRole("textbox", { name: "Corrected memory" }).fill("Controlled synthetic correction");
    await page.getByRole("button", { name: "Save correction" }).click();
    await expect(page.getByRole("button", { name: "Saving…" })).toBeDisabled();
    await expect(buttons.nth(1)).toBeDisabled();
    releaseCorrection();
    await expect(page.getByText("Corrected memory saved.")).toBeVisible();
    releaseRetrieve();
    await page.getByTestId("tab-graph").click();
    await expect(page.getByTestId("retrieve-pending")).toHaveCount(0);
    await expect(page.getByTestId("ranked-list")).toHaveCount(0);
    await expect(page.getByText("Memory changed. Retrieve again for current results.")).toBeVisible();
  } finally {
    releaseCorrection();
    releaseRetrieve();
  }
});

test("actual archived inventory is retained as history but cannot be corrected in the timeline", async ({ page, request }) => {
  const exported = await (await request.get("/api/portability")).json();
  const template = exported.nodes.find((node: { id: string }) => node.id === "mem_incident_1");
  expect(template).toBeDefined();
  const id = randomUUID();
  const archivedAt = new Date().toISOString();
  const content = "Synthetic archived history verification";
  const payload = JSON.stringify({
    ...exported,
    nodes: [{ ...template, id, content, archived_at: archivedAt }],
    edges: [],
    counts: { nodes: 1, edges: 0 },
  });
  const upload = { headers: { "content-type": "application/octet-stream" }, data: payload };
  const preview = await request.post("/api/portability?format=json", upload);
  expect(preview.ok()).toBe(true);
  const { receipt } = await preview.json();
  const applied = await request.post("/api/portability?format=json", {
    ...upload,
    headers: { ...upload.headers, "x-cortexdb-import-preview": receipt },
  });
  expect(applied.ok()).toBe(true);
  const inventory = await (await request.get("/api/memories")).json();
  expect(inventory.nodes.find((node: { id: string }) => node.id === id)).toMatchObject({ archived_at: archivedAt, current: true });
  await page.goto("/");
  await page.getByTestId("tab-timeline").click();
  const archived = page.getByTestId(`archived-${id}`);
  await expect(archived).toContainText(content);
  await expect(archived.getByRole("button", { name: "Correct" })).toHaveCount(0);
  await expect(page.getByTestId(`live-${id}`)).toHaveCount(0);
});

test("malformed successful retrieval and compilation payloads fail without crashing or displaying stale results", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.route("**/api/retrieve", route => route.fulfill({ status: 200, json: {
    iterations: 1, residual: 0, took_ms: 1, converged: true,
    ranked: [{ id: "broken", content: "invalid score", position: 1, via: "seed", score: null, rawScore: 0 }],
    seeds: [], frames: [], redirects: [],
  } }), { times: 1 });
  await page.getByTestId("run-retrieve").click();
  await expect(page.getByTestId("error-banner")).toContainText("Retrieval failed");
  await expect(page.getByTestId("ranked-list")).toHaveCount(0);
  await page.getByTestId("tab-context").click();
  await page.route("**/api/compile", route => route.fulfill({ status: 200, json: {
    text: "invalid block", tokens: 1, max_tokens: 300, count_mode: "estimated", missing_constraint_ids: [],
    blocks: [{ kind: "memory", tokens: 1, items: null }], omitted: [], deduplicated: [],
  } }), { times: 1 });
  await page.getByTestId("run-compile").click();
  await expect(page.getByTestId("error-banner")).toContainText("Context compilation failed");
  await expect(page.getByTestId("compiled-text")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a correction HTTP 200 without a valid receipt is an unknown outcome, never a success", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-timeline").click();
  await page.getByTestId("live-list").getByRole("button", { name: "Correct" }).first().click();
  await page.getByRole("textbox", { name: "Corrected memory" }).fill("Controlled unverified correction response");
  await page.route("**/api/memories", route => route.request().method() === "POST" ?
    route.fulfill({ status: 200, json: { id: "", superseded: [] } }) : route.continue());
  await page.getByRole("button", { name: "Save correction" }).click();
  await expect(page.getByTestId("error-banner")).toContainText("Correction outcome unknown");
  await expect(page.getByText("Corrected memory saved.")).toHaveCount(0);
  await expect(page.getByTestId("correction-form")).toHaveCount(0);
  await expect(page.getByTestId("live-list")).toBeVisible();
});

test("mobile retrieval keeps long content readable and diagnostics keyboard-expandable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const id = "synthetic-" + "x".repeat(128);
  const content = "Line one of a memory.\nLine two: " + "long".repeat(65);
  await page.route("**/api/retrieve", route => route.fulfill({ json: {
    iterations: 2, residual: 0.01, took_ms: 1, converged: false,
    ranked: [{ id, content, position: 1, via: "seed", score: 0.5, rawScore: 0.6, is_guardrail: false }],
    seeds: [{ id, content, seedScore: 0.5 }],
    frames: [{ iteration: 1, residual: 0.01 }], redirects: [],
  } }), { times: 1 });
  await page.goto("/");
  const retrieve = page.getByTestId("run-retrieve");
  expect((await retrieve.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await retrieve.click();
  await expect(page.getByTestId("retrieve-result-summary")).toContainText("Retrieval did not converge");
  const result = page.getByTestId(`ranked-${id}`);
  await expect(result).toContainText(id);
  await expect(result).toContainText("Rank score");
  await expect(result).toContainText("Raw score");
  await expect(page.getByText("Ranking scores compare items within this retrieval")).toBeVisible();
  await expect(page.getByTestId("seed-list")).toContainText(content.replace("\n", " "));
  const toggle = page.getByTestId("iteration-toggle");
  await toggle.focus();
  await toggle.press("Space");
  await expect(page.getByTestId("residual-curve")).toBeHidden();
  await toggle.press("Enter");
  await expect(page.getByTestId("residual-curve")).toBeVisible();
  expect(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
});

test("context reports estimated budget use and all omitted evidence without a horizontal overflow", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const omitted = Array.from({ length: 9 }, (_, index) => ({
    id: `omitted-${index}`, content: `Synthetic omitted item ${index + 1}`, reason: "budget",
  }));
  await page.route("**/api/compile", route => route.fulfill({ json: {
    text: "<OMITTED>9</OMITTED>", tokens: 30, max_tokens: 100, count_mode: "estimated", missing_constraint_ids: [],
    blocks: [], omitted, deduplicated: ["synthetic-duplicate"],
  } }), { times: 1 });
  await page.goto("/");
  await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-context").click();
  await page.getByTestId("budget-input").fill("100");
  await page.getByTestId("run-compile").click();
  await expect(page.getByTestId("context-result-summary")).toContainText("9 omitted");
  await expect(page.getByTestId("context-result-summary")).toContainText("1 deduplicated items");
  await expect(page.getByTestId("token-utilization")).toHaveAttribute("value", "30");
  await expect(page.getByText("70 estimated tokens remaining")).toBeVisible();
  const toggle = page.getByTestId("omitted-expand");
  await expect(toggle).toContainText("3 more omitted items");
  await expect(page.getByTestId("omitted-rest")).toBeHidden();
  await toggle.focus();
  await toggle.press("Enter");
  await expect(page.getByTestId("omitted-rest")).toBeVisible();
  await expect(page.getByTestId("omitted-rest")).toContainText("Synthetic omitted item 9");
  expect((await page.getByTestId("copy-context").boundingBox())?.height).toBeGreaterThanOrEqual(44);
  expect(await page.locator("main").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
});

test("memory history correction and rollback preview move focus and restore it on cancellation", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-timeline").click();
  const correct = page.getByTestId("live-list").getByRole("button", { name: "Correct" }).last();
  expect((await correct.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await correct.click();
  await expect(page.getByRole("textbox", { name: "Corrected memory" })).toBeFocused();
  await page.getByRole("textbox", { name: "Corrected memory" }).press("Escape");
  await expect(page.getByTestId("correction-form")).toHaveCount(0);
  await expect(correct).toBeFocused();
  await page.getByTestId("tab-commits").click();
  const preview = page.getByRole("button", { name: "Preview rollback" }).first();
  expect((await preview.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await preview.click();
  await expect(page.getByRole("heading", { name: "Rollback preview" })).toBeFocused();
  await page.getByTestId("rollback-preview").getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByTestId("rollback-preview")).toHaveCount(0);
  await expect(preview).toBeFocused();
});
