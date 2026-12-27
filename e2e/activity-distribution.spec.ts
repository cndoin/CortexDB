import { expect, test } from '@playwright/test';
import type { ActivityDistribution } from '../app/lib/activity-distribution';

test('commit size distribution matches real ledger counts, supports roving keys and stays contained on mobile', async ({page,request})=>{
  const response=await request.get('/api/activity-distribution?days=7');
  expect(response.ok()).toBe(true);
  const data=await response.json() as ActivityDistribution;
  await page.goto('/');
  await page.getByTestId('workspace-brand').click();
  const panel=page.getByTestId('activity-distribution-panel');
  const grid=panel.getByTestId('activity-distribution-grid');
  await expect(grid.locator('tbody button')).toHaveCount(49);
  const numbers=await grid.locator('tbody td').evaluateAll(cells=>cells.map(cell=>({commits:Number(cell.getAttribute('data-distribution-commits')),operations:Number(cell.getAttribute('data-distribution-operations'))})));
  expect(numbers).toEqual(data.rows.flatMap(row=>row.cells));
  await expect(panel).toContainText(`${data.totals.commits.toLocaleString('en-US')} included commits`);
  await expect(grid.locator('tbody button[tabindex="0"]')).toHaveCount(1);
  const sample=grid.getByTestId('distribution-cell-2-3');
  await sample.click();
  await expect(sample).toBeFocused();
  await expect(sample).toHaveAttribute('aria-pressed','true');
  await expect(panel.getByTestId('distribution-detail')).toContainText(data.columns[3].day);
  await expect(panel.getByTestId('distribution-detail')).toContainText('2–4');
  await sample.press('ArrowRight');
  const next=grid.getByTestId('distribution-cell-2-4');
  await expect(next).toBeFocused();
  await expect(next).toHaveAttribute('tabindex','0');
  await next.press('Home');
  await expect(grid.getByTestId('distribution-cell-2-0')).toBeFocused();
  await grid.getByTestId('distribution-cell-2-0').press('Control+End');
  await expect(grid.getByTestId('distribution-cell-6-6')).toBeFocused();
  await expect(grid.locator('tbody button[tabindex="0"]')).toHaveCount(1);
  await page.getByTestId('heatmap-metric').selectOption('operations');
  for(let r=0;r<data.rows.length;r++) for(let c=0;c<data.columns.length;c++) {
    const n=data.rows[r].cells[c].operations;
    await expect(grid.getByTestId(`distribution-cell-${r}-${c}`)).toHaveText(n===0?'·':n>999?'999+':String(n));
  }
  await page.getByTestId('heatmap-range').selectOption('30');
  await expect(grid.locator('tbody button')).toHaveCount(210);
  const region=panel.getByRole('region',{name:'Commit size distribution, horizontally scrollable'});
  for(const width of [390,320]){
    await page.setViewportSize({width,height:844});
    await expect(region).toBeVisible();
    expect(await region.evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);
    expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
  const label=region.getByRole('rowheader').first();
  await region.evaluate(el=>{el.scrollLeft=0;});
  const left=await label.evaluate(el=>el.getBoundingClientRect().x);
  await region.evaluate(el=>{el.scrollLeft=el.scrollWidth;});
  expect(Math.abs(await label.evaluate(el=>el.getBoundingClientRect().x)-left)).toBeLessThanOrEqual(5);
  await expect(grid.locator('tbody button[tabindex="0"]')).toHaveCount(1);
});

test('distribution failure and malformed successful response never appear as empty activity',async({page})=>{
  await page.route('**/api/activity-distribution?*',route=>route.fulfill({status:503,json:{error:'Synthetic outage'}}));
  await page.goto('/');
  await page.getByTestId('workspace-brand').click();
  const panel=page.getByTestId('activity-distribution-panel');
  await expect(panel.getByTestId('distribution-error')).toBeVisible();
  await expect(panel.getByTestId('activity-distribution-grid')).toHaveCount(0);
  await expect(panel).not.toContainText('No eligible commits');
  await page.unroute('**/api/activity-distribution?*');
  await page.route('**/api/activity-distribution?*',route=>route.fulfill({json:{days:7,totals:{commits:0,operations:0},rows:[]}}),{times:1});
  await panel.getByTestId('distribution-refresh').click();
  await expect(panel.getByTestId('distribution-error')).toBeVisible();
  await expect(panel.getByTestId('activity-distribution-grid')).toHaveCount(0);
  await panel.getByTestId('distribution-refresh').click();
  await expect(panel.getByTestId('activity-distribution-grid').locator('tbody button')).toHaveCount(49);
});
