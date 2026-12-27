import { expect, test } from "@playwright/test";

test("malformed graph successes are retryable, not empty or misleading graphs", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  const graph = page.getByTestId("graph-explorer");
  await page.route("**/api/graph?after=*", route => route.fulfill({ json: { nodes: [{ id: "broken" }], next: null } }), { times: 1 });
  await graph.getByRole("button", { name: "Browse memory relationships" }).click();
  await expect(graph.getByRole("alert")).toHaveText("Could not load memories.");
  await graph.getByRole("button", { name: "Retry inventory" }).click();
  await expect(graph.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  await page.route("**/api/graph?focus=*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    // A broken response would previously render the wrong center/list.
    data.edges[0].from_id = "no-such-endpoint";
    await route.fulfill({ response, json: data });
  }, { times: 1 });
  await graph.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await graph.getByRole("button", { name: "Find" }).click();
  await expect(graph.getByRole("alert")).toHaveText("Could not load relationships for this memory.");
  await expect(graph.locator("canvas")).toHaveCount(0);
  await graph.getByRole("button", { name: "Retry relationships" }).click();
  await expect(graph.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await expect(graph.getByRole("alert")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("small-screen graph keeps touch controls large and offers a keyboard scroll region", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const graph = page.getByTestId("graph-explorer");
  await graph.getByRole("button", { name: "Browse memory relationships" }).click();
  await graph.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await graph.getByRole("button", { name: "Find" }).click();
  const zoom = graph.getByRole("button", { name: "Zoom in" });
  await expect(zoom).toBeVisible();
  expect((await zoom.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect((await zoom.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  await zoom.click();
  const map = graph.getByRole("region", { name: "Scrollable relation map" });
  await expect(map).toBeVisible();
  await expect.poll(() => map.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await map.focus();
  await expect(map).toBeFocused();
  const before = await map.evaluate(el => el.scrollLeft);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => map.evaluate(el => el.scrollLeft)).toBeGreaterThan(before);
  expect(await graph.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(graph.getByRole("list", { name: "Relationship list" }).getByRole("button").first()).toBeVisible();
});
