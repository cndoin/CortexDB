import { expect, test } from "@playwright/test";

test("unavailable memory and commit reads are not mistaken for empty data, and each can retry", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/memories", route => route.fulfill({
    status: 503, contentType: "application/json", body: '{"error":"synthetic outage"}',
  }), { times: 1 });
  await page.route("**/api/commits?*", route => route.abort(), { times: 1 });
  await page.goto("/");
  const stats = page.getByTestId("stats");
  await expect(stats).toContainText("Memory inventory unavailable");
  await expect(stats).not.toContainText("0 not invalidated");
  await page.getByTestId("tab-timeline").click();
  await expect(page.getByTestId("timeline-retry")).toBeVisible();
  await expect(page.getByText("Nothing superseded yet.")).toHaveCount(0);
  await expect(page.getByTestId("dead-list")).toHaveCount(0);
  await page.getByTestId("timeline-retry").click();
  await expect(page.getByTestId("live-list")).toContainText("ninety seconds");
  await expect(page.getByTestId("dead-list")).toContainText("thirty seconds");
  await expect(stats).toContainText(/\d+ not invalidated/);
  await page.getByTestId("tab-commits").click();
  await expect(page.getByTestId("commits-retry")).toBeVisible();
  await expect(page.getByTestId("commit-list")).toHaveCount(0);
  await expect(page.getByText("No commits yet.")).toHaveCount(0);
  await page.getByTestId("commits-retry").click();
  await expect(page.getByTestId("commit-list").locator("li").first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("a successful empty response can accurately display empty inventories", async ({ page }) => {
  // Response fixture represents a successful, explicitly empty database, not a failed request.
  await page.route("**/api/memories", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ nodes: [], edges: [], stats: { nodes: 0, live: 0, invalidated: 0, edges: 0, commits: 0 } }),
  }), { times: 1 });
  await page.route("**/api/commits?*", route => route.fulfill({
    status: 200, contentType: "application/json", body: '{"commits":[]}',
  }), { times: 1 });
  await page.goto("/");
  await expect(page.getByTestId("stats")).toContainText("0 not invalidated");
  await expect(page.getByTestId("inventory-retry")).toHaveCount(0);
  await page.getByTestId("tab-timeline").click();
  await expect(page.getByText("Nothing superseded yet.")).toBeVisible();
  await page.getByTestId("tab-commits").click();
  await expect(page.getByText("No commits yet.")).toBeVisible();
  await expect(page.getByTestId("commits-retry")).toHaveCount(0);
});
