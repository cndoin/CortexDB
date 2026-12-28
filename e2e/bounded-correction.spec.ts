import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { parseExport } from "../src/storage/portability.js";

test("a current memory with a bounded valid window offers no impossible strict correction", async ({ page, request }) => {
  const exported = parseExport(await (await request.get("/api/portability")).json());
  const template = exported.nodes.find(node => node.id === "mem_incident_1")!;
  const bounded = randomUUID(), open = randomUUID();
  const now = Date.now();
  const nodes = [
    { ...template, id: bounded, content: "Synthetic currently valid bounded audit memory.", memory_type: "SEMANTIC", valid_from: new Date(now - 60_000).toISOString(), valid_to: new Date(now + 3_600_000).toISOString(), recorded_at: new Date(now - 60_000).toISOString(), invalidated_at: null },
    { ...template, id: open, content: "Synthetic open audit memory.", memory_type: "SEMANTIC", valid_from: new Date(now - 60_000).toISOString(), valid_to: null, recorded_at: new Date(now - 60_000).toISOString(), invalidated_at: null },
  ];
  const upload = JSON.stringify({ ...exported, nodes, edges: [], counts: { nodes: 2, edges: 0 } });
  const url = "/api/portability?format=json";
  const headers = { "content-type": "application/octet-stream" };
  const preview = await request.post(url, { headers, data: upload });
  expect(preview.ok()).toBeTruthy();
  const { receipt } = await preview.json();
  const imported = await request.post(url, { headers: { ...headers, "x-cortexdb-import-preview": receipt }, data: upload });
  expect(imported.ok()).toBeTruthy();
  await page.goto("/");
  await page.getByTestId("tab-timeline").click();
  const row = page.getByTestId(`live-${bounded}`);
  await expect(row).toContainText("Validity has an end date; direct correction is unavailable.");
  await expect(row.getByRole("button", { name: "Correct", exact: true })).toHaveCount(0);
  await expect(page.getByTestId(`live-${open}`).getByRole("button", { name: "Correct", exact: true })).toBeEnabled();
  await page.getByTestId("locale-toggle").click();
  await expect(row).toContainText("已设定有效截止时间；无法直接修正。");
  const before = await (await request.get("/api/memories")).json();
  const rejected = await request.post("/api/memories", { data: { action:"correct", id: bounded, original: nodes[0].content, content:"Rejected synthetic correction" } });
  expect(rejected.status()).toBe(409);
  const after = await (await request.get("/api/memories")).json();
  expect(after.stats).toEqual(before.stats);
});
