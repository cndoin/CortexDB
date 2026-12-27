import {expect,test} from "@playwright/test";

test("real heatmap totals, metric and range selection with mobile containment",async({page,request})=>{
  const res=await request.get("/api/activity-heatmap?days=7");
  expect(res.ok()).toBe(true);
  const data=await res.json();
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(168);
  await expect(page.getByTestId("heatmap-daily-commits").locator("svg circle")).toHaveCount(7);
  await expect(page.getByTestId("heatmap-daily-operations").locator("svg rect")).toHaveCount(7);
  await expect(page.getByTestId("heatmap-stat-0")).toHaveText(data.cells.reduce((sum:number,c:{commits:number}|null)=>sum+(c?.commits??0),0).toLocaleString("en-US"));
  await page.getByTestId("heatmap-metric").selectOption("operations");
  await expect(page.getByTestId("heatmap-stat-0")).toHaveText(data.cells.reduce((sum:number,c:{operations:number}|null)=>sum+(c?.operations??0),0).toLocaleString("en-US"));
  await page.getByTestId("heatmap-range").selectOption("30");
  await expect(page.getByTestId("heatmap-grid").locator("tbody td")).toHaveCount(720);
  await page.setViewportSize({width:320,height:844});
  for (const id of ["heatmap-range","heatmap-metric","heatmap-scale","heatmap-values","heatmap-refresh"]) {
    const target=page.getByTestId(id);
    await expect(target).toBeVisible();
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await expect(page.getByRole("region",{name:"UTC date and hour grid, horizontally scrollable"})).toBeVisible();
});

test("activity errors do not masquerade as an empty heatmap and refresh recovers",async({page})=>{
  await page.route("**/api/activity-heatmap?*",route=>route.fulfill({status:503,body:"unavailable"}));
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  await expect(page.getByTestId("heatmap-error")).toBeVisible();
  await expect(page.getByTestId("heatmap-grid")).toHaveCount(0);
  await page.unroute("**/api/activity-heatmap?*");
  await page.getByTestId("heatmap-refresh").click();
  await expect(page.getByTestId("heatmap-grid")).toBeVisible();
});

test("heatmap exact values remain keyboard and touch discoverable with both scales", async ({page, request})=>{
  const response=await request.get("/api/activity-heatmap?days=7");
  const snapshot=await response.json();
  await page.goto("/");
  await page.getByTestId("workspace-brand").click();
  const grid=page.getByTestId("heatmap-grid");
  await expect(grid.locator('button[tabindex="0"]')).toHaveCount(1);
  const index=snapshot.cells.findIndex((c:{commits:number}|null)=>c&&c.commits>0);
  expect(index).toBeGreaterThanOrEqual(0);
  const row=Math.floor(index/24),hour=index%24;
  const cell=page.getByTestId(`hour-cell-${row}-${hour}`);
  await cell.click();
  await expect(page.getByTestId("hour-detail")).toContainText(String(snapshot.cells[index].commits));
  await expect(cell).toHaveAttribute("aria-pressed","true");
  await cell.press("Home");
  await expect(page.getByTestId(`hour-cell-${row}-0`)).toBeFocused();
  await page.getByTestId("heatmap-scale").selectOption("fixed");
  await expect(grid).toBeVisible();
  await page.getByTestId("heatmap-scale").selectOption("relative");
  await page.getByTestId("heatmap-scale").selectOption("log");
  await cell.click();
  const exact=await page.getByTestId("hour-detail").textContent();
  const aria=await cell.getAttribute("aria-label");
  await page.getByTestId("heatmap-values").click();
  await expect(cell).toHaveText("");
  await expect(cell).toHaveAttribute("aria-label",aria!);
  await expect(page.getByTestId("hour-detail")).toHaveText(exact!);
  await page.getByTestId("heatmap-values").click();
  await expect(cell).toHaveText(String(snapshot.cells[index].commits));
  await page.setViewportSize({width:320,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await expect(page.getByTestId("hour-detail")).toBeVisible();
});
