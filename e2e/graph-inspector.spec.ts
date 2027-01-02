import { expect, test } from "@playwright/test";

test("the graph browser reads the actual demo memory inventory and directed relationships", async ({ page, request }) => {
  const response = await request.get("/api/graph?after=");
  expect(response.ok()).toBe(true);
  const inventory = await response.json();
  expect(inventory.nodes.some((node: { id: string }) => node.id === "mem_incident_1")).toBe(true);
  expect(inventory.nodes.length).toBeLessThanOrEqual(50);
  const after = await request.get("/api/graph?after=mem_incident_1");
  expect((await after.json()).nodes.every((node: { id: string }) => node.id > "mem_incident_1")).toBe(true);

  const focus = await request.get("/api/graph?focus=mem_timeout_4&edge_after=0");
  expect(focus.ok()).toBe(true);
  const data = await focus.json();
  expect(data.center.id).toBe("mem_timeout_4");
  const incoming = data.edges.find((edge: { from_id: string; to_id: string; kind: string }) =>
    edge.from_id === "mem_timeout_3" && edge.to_id === "mem_timeout_4" && edge.kind === "REPLACED_BY");
  expect(incoming).toBeDefined();
  expect(data.neighbours.find((node: { id: string }) => node.id === "mem_timeout_3").invalidated).toBe(true);
  const next = await request.get("/api/graph?focus=mem_timeout_4&edge_after=" + incoming.id);
  expect((await next.json()).edges.every((edge: { id: number }) => edge.id > incoming.id)).toBe(true);
  for (const query of ["focus=mem_timeout_4&edge_after=NaN", "edge_after=1", "focus=mem_timeout_4&after=x", "db=/tmp/other.db", "focus=a&focus=b"]) {
    expect((await request.get("/api/graph?" + query)).status()).toBe(400);
  }
  expect((await request.get("/api/graph?focus=not-a-demo-memory")).status()).toBe(404);

  await page.goto("/");
  const graph = page.getByTestId("graph-explorer");
  await graph.getByRole("button", { name: "Browse memory relationships" }).click();
  await expect(graph.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  await graph.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await graph.getByRole("button", { name: "Find" }).click();
  await expect(graph.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await expect(graph.locator("canvas")).toBeVisible();
  await expect(graph.getByText("← REPLACED_BY")).toBeVisible();
  await expect(graph.getByRole("list",{name:"Relationship list"}).getByText("Invalidated", { exact: true })).toBeVisible();
  await graph.getByRole("button", { name: /two hundred/ }).last().click();
  await expect(graph.getByRole("heading", { name: /two hundred/ })).toBeVisible();
});

test("graph errors clear after reconnecting or repeating the same focus", async ({ page }) => {
  await page.goto("/");
  const graph = page.getByTestId("graph-explorer");
  const toggle = graph.getByRole("button", { name: "Browse memory relationships" });
  await page.route("**/api/graph?after=*", route => route.abort(), { times: 1 });
  await toggle.click();
  await expect(graph.getByRole("alert")).toHaveText("Could not load memories.");
  await toggle.click();
  await toggle.click();
  await expect(graph.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  const lookup = graph.getByRole("textbox", { name: "Memory ID" });
  const find = graph.getByRole("button", { name: "Find" });
  await page.route("**/api/graph?focus=*", route => route.abort(), { times: 1 });
  await lookup.fill("mem_timeout_4");
  await find.click();
  await expect(graph.getByRole("alert")).toHaveText("Could not load relationships for this memory.");
  await find.click();
  await expect(graph.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await expect(graph.getByRole("alert")).toHaveCount(0);
});

test("failed retrieval and context compilation do not display an earlier query's output", async ({ page }) => {
  await page.goto("/");
  const input = page.getByTestId("query-input");
  const retrieve = page.getByTestId("run-retrieve");
  await input.fill("billing timeout");
  await retrieve.click();
  await expect(page.getByTestId("ranked-list")).toContainText("ninety seconds");
  await page.route("**/api/retrieve", route => route.abort(), { times: 1 });
  await input.fill("a new disconnected query");
  await retrieve.click();
  await expect(page.getByTestId("error-banner")).toContainText("Retrieval failed");
  await expect(page.getByTestId("ranked-list")).toHaveCount(0);
  await expect(retrieve).toBeEnabled();
  await input.fill("billing timeout");
  await retrieve.click();
  await expect(page.getByTestId("ranked-list")).toContainText("ninety seconds");
  await expect(page.getByTestId("error-banner")).toHaveCount(0);

  await page.getByTestId("tab-context").click();
  await page.getByTestId("compile-query").fill("compliance records audit stream");
  await page.getByTestId("run-compile").click();
  await expect(page.getByTestId("token-count")).toBeVisible();
  await page.route("**/api/compile", route => route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"synthetic outage"}' }), { times: 1 });
  await page.getByTestId("compile-query").fill("a different question");
  await page.getByTestId("run-compile").click();
  await expect(page.getByTestId("error-banner")).toContainText("synthetic outage");
  await expect(page.getByTestId("token-count")).toHaveCount(0);
  await expect(page.getByTestId("run-compile")).toBeEnabled();
});

test("mobile header and keyboard graph navigation work without a theme hydration error", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "light" });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  const stats = page.getByTestId("stats");
  await expect(stats).toContainText(/\d+ not invalidated/);
  const withinViewport = await stats.evaluate(element =>
    [...element.children].every(child => child.getBoundingClientRect().right <= window.innerWidth));
  expect(withinViewport).toBe(true);
  const graphTab = page.getByTestId("tab-graph");
  await expect(graphTab).toHaveAttribute("aria-pressed", "true");
  const panel = page.getByTestId("graph-explorer");
  const button = panel.getByRole("button", { name: "Browse memory relationships" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  const lookup = panel.getByRole("textbox", { name: "Memory ID" });
  await lookup.fill("mem_timeout_4");
  await lookup.press("Enter");
  await expect(panel.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await expect(panel.getByRole("heading", { name: /ninety seconds/ })).toBeFocused();
  expect(await panel.evaluate(element => {
    const detail = element.querySelector('[data-testid="graph-detail"]')!;
    const inventory = element.querySelector('[data-testid="graph-inventory"]')!;
    return detail.getBoundingClientRect().top < inventory.getBoundingClientRect().top;
  })).toBe(true);

  await expect(panel.locator("canvas")).toBeVisible();
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await panel.locator("canvas").evaluate(element => element.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
  await panel.getByRole("button", { name: "Zoom in" }).click();
  await expect(panel.getByText("150%", { exact: true })).toBeVisible();
  expect(await panel.getByTestId("graph-map-viewport").evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await panel.getByRole("button", { name: "Reset zoom" }).click();

  await page.getByTestId("theme-toggle").click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(errors).toEqual([]);
});

test("graph inventory filter, explicit clear, bounded zoom and map selection use real records", async ({ page, request }) => {
  await page.goto("/");
  const panel = page.getByTestId("graph-explorer");
  await panel.getByRole("button", { name: "Browse memory relationships" }).click();
  const filter = panel.getByRole("textbox", { name: "Filter current page" });
  await expect(panel.getByText(/Showing \d+ of \d+ on this page/)).toBeVisible();
  await filter.fill("ninety seconds");
  await expect(panel.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: /two hundred/ })).toHaveCount(0);
  await panel.getByRole("button", { name: /ninety seconds/ }).click();
  await expect(panel.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await panel.getByRole("button", { name: "Clear selection" }).click();
  await expect(panel.getByRole("textbox", { name: "Memory ID" })).toBeFocused();
  await expect(panel.getByText("Select a memory to see its relationships.")).toBeVisible();
  await expect(panel.locator("canvas")).toHaveCount(0);
  await filter.fill("no matching record zz");
  await expect(panel.getByText("No matches on this page. Clear the filter or browse another page.")).toBeVisible();
  await panel.getByRole("button", { name: "Clear filter" }).click();
  await expect(panel.getByRole("button", { name: /two hundred/ })).toBeVisible();

  const response = await request.get("/api/graph?focus=mem_timeout_4");
  expect(response.ok()).toBe(true);
  const data = await response.json();
  expect(data.neighbours.length).toBeGreaterThan(0);
  expect(data.neighbours.length).toBeLessThanOrEqual(18);
  await panel.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await panel.getByRole("button", { name: "Find" }).click();
  await expect(panel.locator("canvas")).toBeVisible();
  const viewport = panel.getByTestId("graph-map-viewport");
  await panel.getByRole("button", { name: "Zoom in" }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("150%", { exact: true })).toBeVisible();
  await expect.poll(() => viewport.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  await panel.getByRole("button", { name: "Zoom in" }).click();
  await expect(panel.getByText("200%", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  await panel.getByRole("button", { name: "Reset zoom" }).click();
  await expect(panel.getByText("100%", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Zoom out" })).toBeDisabled();

  // The first outer-ring node is directly above the center (logical 360,38).
  // Its content comes from the API, not a hard-coded invented result.
  const canvas = panel.locator("canvas");
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await canvas.click({ position: { x: box!.width / 2, y: box!.height * 38 / 360 } });
  await expect(panel.getByRole("heading", { name: data.neighbours[0].content })).toBeVisible();
  await expect(panel.getByRole("textbox", { name: "Memory ID" })).toHaveValue(data.neighbours[0].id);
});

test("graph offers direct recovery controls without hiding earlier errors", async ({ page }) => {
  await page.goto("/");
  const panel = page.getByTestId("graph-explorer");
  await page.route("**/api/graph?after=*", route => route.abort(), { times: 1 });
  await panel.getByRole("button", { name: "Browse memory relationships" }).click();
  await expect(panel.getByRole("alert")).toHaveText("Could not load memories.");
  await panel.getByRole("button", { name: "Retry inventory" }).click();
  await expect(panel.getByRole("button", { name: /ninety seconds/ })).toBeVisible();
  await page.route("**/api/graph?focus=*", route => route.abort(), { times: 1 });
  await panel.getByRole("textbox", { name: "Memory ID" }).fill("mem_timeout_4");
  await panel.getByRole("button", { name: "Find" }).click();
  await expect(panel.getByRole("alert")).toHaveText("Could not load relationships for this memory.");
  await panel.getByRole("button", { name: "Retry relationships" }).click();
  await expect(panel.getByRole("heading", { name: /ninety seconds/ })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
});
