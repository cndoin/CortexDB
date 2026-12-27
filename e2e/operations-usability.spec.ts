import { expect, test } from "@playwright/test";

test("benchmark distinguishes unavailable and malformed evidence, then reloads the real archived report in a scrollable mobile panel", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.route("**/api/benchmark", route => route.abort());
  await page.getByTestId("workspace-nav-toggle").click();
  await page.getByTestId("tab-benchmark").click();
  const panel = page.getByTestId("benchmark-panel");
  const refresh = panel.getByTestId("benchmark-refresh");
  await expect(panel.getByTestId("benchmark-error")).toBeVisible();
  await expect(panel.getByTestId("benchmark-table")).toHaveCount(0);
  await page.unroute("**/api/benchmark");
  await page.route("**/api/benchmark", route => route.fulfill({
    json: { available: true, systems: [{ name: "synthetic-invalid" }] },
  }), { times: 1 });
  await refresh.click();
  await expect(panel.getByTestId("benchmark-error")).toBeVisible();
  await page.route("**/api/benchmark", route => route.fulfill({
    json: { available: false, message: "No benchmark results recorded yet." },
  }), { times: 1 });
  await refresh.click();
  await expect(panel.getByTestId("benchmark-missing")).toContainText("No benchmark results");
  await expect(panel.getByTestId("benchmark-table")).toHaveCount(0);
  await refresh.click();
  await expect(panel.getByTestId("benchmark-table")).toContainText("TC-SynPPR");
  await expect(panel).toContainText("Archived measurements, not live performance");
  await expect(panel).toContainText("Shared invalidation filters do not establish a single-variable ablation.");
  await expect(panel).toContainText("Labelled stale share %");
  const region = panel.getByRole("region", { name: /System metrics table/ }).first();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await region.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
    expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    expect(await page.locator("main").evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  }
  await region.focus();
  await expect(region).toBeFocused();
});

test("database, model and token panels distinguish failed reads from current or empty data and retry real endpoints", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();

  await page.route("**/api/database-status", route => route.abort());
  await page.getByTestId("management-database").click();
  const database = page.getByTestId("database-status-panel");
  await expect(database.getByRole("alert")).toContainText("Could not read database status");
  await expect(database.getByText("Relationships / commits", { exact: true })).toHaveCount(0);
  await page.unroute("**/api/database-status");
  await database.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(database).toContainText("Schema / journal mode");
  await expect(database).toContainText("Checked at");
  await page.route("**/api/database-status", route => route.fulfill({ json: {} }), { times: 1 });
  await database.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(database.getByRole("alert")).toBeVisible();
  await expect(database.getByText("Relationships / commits", { exact: true })).toHaveCount(0);

  await page.route("**/api/models", route => route.abort());
  await page.getByTestId("management-models").click();
  const models = page.getByTestId("model-panel");
  await expect(models.getByRole("alert")).toBeVisible();
  await expect(models.getByRole("button", { name: "Refresh status" })).toBeEnabled();
  await page.unroute("**/api/models");
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByTestId("model-status")).toBeVisible();
  await page.route("**/api/models", route => route.fulfill({ json: {} }), { times: 1 });
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByRole("alert")).toBeVisible();
  await expect(models.getByTestId("model-status")).toHaveCount(0);

  await page.route("**/api/token-usage", route => route.abort());
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  await expect(tokens.getByRole("alert")).toContainText("Current counts are unknown");
  await expect(tokens.getByText("Successful compilations", { exact: true })).toHaveCount(0);
  await expect(tokens.getByRole("button", { name: "Reset usage" })).toBeDisabled();
  await page.unroute("**/api/token-usage");
  await tokens.getByRole("button", { name: "Refresh usage" }).click();
  await expect(tokens.getByText("Successful compilations", { exact: true })).toBeVisible();
  await expect(tokens.getByRole("alert")).toHaveCount(0);
});


test("failed model change and token reset leave the outcome unknown until refresh", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  // Synthetic status fixture only; intercept the mutation completely so no
  // model is loaded and no real counters are changed by this failure test.
  await page.route("**/api/models", route => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { error: "Synthetic model service outage" } })
    : route.fulfill({ json: { models: [{ model: "synthetic/model", dimensions: 384, dtype: "q8",
      device: "cpu", key: "synthetic/model@q8", available: true }], activeModel: null, busy: false, cached: {} } }));
  await page.getByTestId("management-models").click();
  const models = page.getByTestId("model-panel");
  await models.getByRole("button", { name: "Enable neural model" }).click();
  await expect(models.getByRole("alert")).toContainText("Current model state is unknown");
  await expect(models.getByRole("button", { name: "Enable neural model" })).toHaveCount(0);
  await page.unroute("**/api/models");
  await models.getByRole("button", { name: "Refresh status" }).click();
  await expect(models.getByTestId("model-status")).toBeVisible();

  await page.route("**/api/token-usage", route => route.request().method() === "POST"
    ? route.fulfill({ status: 503, json: { error: "Synthetic usage service outage" } })
    : route.fulfill({ json: { compilations: 1, tokens: 22, budget: 100, omitted: 0, byBlock: {} } }));
  await page.getByTestId("management-tokens").click();
  const tokens = page.getByTestId("token-usage-panel");
  await tokens.getByRole("button", { name: "Reset usage" }).click();
  await expect(tokens.getByRole("alert")).toContainText("Current counts are unknown");
  await expect(tokens.getByText("Successful compilations", { exact: true })).toHaveCount(0);
  await expect(tokens.getByRole("button", { name: "Reset usage" })).toBeDisabled();
  await page.unroute("**/api/token-usage");
  await tokens.getByRole("button", { name: "Refresh usage" }).click();
  await expect(tokens.getByText("Successful compilations", { exact: true })).toBeVisible();
});
