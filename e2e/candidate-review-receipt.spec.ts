import { expect, test } from "@playwright/test";

test("candidate review does not acknowledge malformed success receipts or keep stale queue actionable", async ({page}) => {
  const id="00000000-0000-4000-8000-000000000001";
  const candidate={id,state:"pending",node_id:null,created_at:"2026-01-01T00:00:00.000Z",content:"Gateway timeout is 30 seconds."};
  let queueValid=true;
  let postCount=0;
  await page.route("**/api/candidate-review?*",route=>route.fulfill({json:queueValid ? {entries:[candidate],next:null} : {entries:[null],next:null}}));
  await page.route("**/api/candidate-review",route=>{
    postCount++;
    return route.fulfill({json:postCount===1 ? {state:"approved"} :
      {id,state:"pending",node_id:null,reason:"Fresh confirmation required",reason_code:"newer_authoritative_conflict"}});
  });
  await page.goto("/");
  await page.getByTestId("tab-management").click();
  await page.getByTestId("management-candidates").click();
  await expect(page.getByText(candidate.content)).toBeVisible();
  await page.getByRole("button",{name:"Review",exact:true}).click();
  await page.getByRole("button",{name:"Approve and save"}).click();
  await expect(page.getByRole("alert").filter({hasText:"Review outcome unknown. Refresh the queue before trying again."})).toBeVisible();
  await expect(page.getByText(candidate.content)).toHaveCount(0);
  await expect(page.getByRole("button",{name:"Approve and save"})).toHaveCount(0);
  expect(postCount).toBe(1);
  await page.getByRole("button",{name:"Refresh",exact:true}).click();
  await expect(page.getByText(candidate.content)).toBeVisible();
  await page.getByRole("button",{name:"Review",exact:true}).click();
  await page.getByRole("button",{name:"Approve and save"}).click();
  await expect(page.getByRole("alert").filter({hasText:"Fresh confirmation required"})).toBeVisible();
  await expect(page.getByText(candidate.content)).toBeVisible();
  queueValid=false;
  await page.getByRole("button",{name:"Refresh",exact:true}).click();
  await expect(page.getByRole("alert").filter({hasText:"The review queue is unavailable."})).toBeVisible();
  await expect(page.getByText(candidate.content)).toHaveCount(0);
  expect(postCount).toBe(2);
});
