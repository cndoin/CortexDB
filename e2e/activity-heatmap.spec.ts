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
