import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { parseExport } from "../src/storage/portability.js";

test("conflict entries offer correction only for open validity, with an explicit reason for bounded facts", async ({ page, request }) => {
  const exported = parseExport(await (await request.get("/api/portability")).json());
  const template = exported.nodes.find(node => node.id === "mem_incident_1")!;
  const bounded = randomUUID(), open = randomUUID(), now = Date.now();
  const shared = { ...template, topic: "billing", memory_type: "SEMANTIC", valid_from: new Date(now - 60_000).toISOString(), recorded_at: new Date(now - 60_000).toISOString(), invalidated_at: null };
  const nodes = [
    { ...shared, id: bounded, content: "the billing service timeout is 30 seconds", valid_to: new Date(now + 3_600_000).toISOString() },
    { ...shared, id: open, content: "the billing service timeout is 90 seconds", valid_to: null },
  ];
  const upload = JSON.stringify({ ...exported, nodes, edges: [], counts: { nodes: 2, edges: 0 } });
  const url = "/api/portability?format=json", headers = { "content-type": "application/octet-stream" };
  const preview = await request.post(url, { headers, data: upload });
  expect(preview.ok()).toBeTruthy();
  const { receipt } = await preview.json();
  expect((await request.post(url, { headers: { ...headers, "x-cortexdb-import-preview": receipt }, data: upload })).ok()).toBeTruthy();
  await page.goto("/");
  await page.getByTestId("tab-conflicts").click();
  const pair = page.getByTestId("conflicts-list").locator(":scope > li").filter({ hasText: bounded }).filter({ hasText: open }).first();
  await expect(pair).toBeVisible();
  const boundedSide = pair.getByText(bounded, { exact: true }).locator("..");
  const openSide = pair.getByText(open, { exact: true }).locator("..");
  await expect(boundedSide.getByTestId(`bounded-conflict-correction-${bounded}`)).toHaveText("Validity has an end date; direct correction is unavailable.");
  await expect(boundedSide.getByRole("button", { name: "Review evidence and correct" })).toHaveCount(0);
  await openSide.getByRole("button", { name: "Review evidence and correct" }).click();
  await expect(page.getByTestId("correction-form")).toBeVisible();
  await expect(page.getByTestId("correction-form").getByRole("textbox")).toHaveValue(nodes[1].content);
  await page.getByTestId("correction-form").getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("tab-conflicts").click();
  await page.getByTestId("locale-toggle").click();
  await expect(pair.getByTestId(`bounded-conflict-correction-${bounded}`)).toHaveText("已设定有效截止时间；无法直接修正。");
});
