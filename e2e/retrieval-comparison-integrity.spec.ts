import { expect, test } from "@playwright/test";

test("retrieval comparison invalidates edited drafts and rejects malformed successful responses", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await page.getByTestId("tab-comparison").click();
  const query = page.getByRole("textbox", { name: "Query" });
  const run = page.getByRole("button", { name: "Compare", exact: true });
  const result = page.getByTestId("retrieval-comparison-result");
  await query.fill("billing timeout");
  await run.click();
  await expect(result).toContainText("billing timeout");
  await query.fill("new billing query");
  await expect(result).toHaveCount(0);
  await page.route("**/api/compare-retrieval", route => route.fulfill({ json: { shared: 0, runs: [] } }), { times: 1 });
  await run.click();
  const failure = page.getByRole("alert").filter({ hasText: "Could not compare retrieval" });
  await expect(failure).toBeVisible();
  await expect(result).toHaveCount(0);
  await run.click();
  await expect(result).toContainText("new billing query");
  await expect(failure).toHaveCount(0);
  await page.getByRole("combobox", { name: "First mode" }).selectOption("lexical");
  await expect(result).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("an edited comparison ignores a late response from its previous request", async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const intercepted = new Promise<void>(resolve => { started = resolve; });
  let finished!: () => void;
  const settled = new Promise<void>(resolve => { finished = resolve; });
  await page.goto("/");
  await page.getByTestId("tab-comparison").click();
  await page.route("**/api/compare-retrieval", async route => {
    const response = await route.fetch();
    started();
    await held;
    // Browser abort may already have discarded the original request.
    await route.fulfill({ response }).catch(() => undefined);
    finished();
  }, { times: 1 });
  const query = page.getByRole("textbox", { name: "Query" });
  const run = page.getByRole("button", { name: "Compare", exact: true });
  const result = page.getByTestId("retrieval-comparison-result");
  try {
    await query.fill("billing timeout");
    await run.click();
    await intercepted;
    await query.fill("compliance records");
    await expect(run).toBeEnabled();
    await run.click();
    await expect(result).toContainText("compliance records");
    release();
    await settled;
    await expect(result).not.toContainText("Query: billing timeout");
    await expect(result).toContainText("compliance records");
  } finally { release(); }
});
