import {expect,test} from "@playwright/test";

test("local Inspector rejects nonlocal Host and invalid request types without accounting side effects",async({request})=>{
  const before=await (await request.get("/api/token-usage")).json();
  for(const path of ["/api/memories","/api/activity-heatmap?days=7"]) {
    const rejected=await request.get(path,{headers:{Host:"untrusted.invalid:3100"}});
    expect(rejected.status()).toBe(403);
  }
  for(const [path,data] of [
    ["/api/retrieve",{query:{object:"not text"}}],
    ["/api/retrieve",{query:"billing timeout",topK:0}],
    ["/api/compile",{query:"billing timeout",max_tokens:"300"}],
    ["/api/compile",{query:"billing timeout",max_tokens:65537}],
  ] as const) {
    const rejected=await request.post(path,{data});
    expect(rejected.status()).toBe(400);
  }
  const foreign=await request.post("/api/compile",{headers:{origin:"https://other.invalid"},data:{query:"billing timeout",max_tokens:300}});
  expect(foreign.status()).toBe(415);
  expect(await (await request.get("/api/token-usage")).json()).toEqual(before);
  const accepted=await request.post("/api/retrieve",{data:{query:"billing timeout",topK:5}});
  expect(accepted.status()).toBe(200);
  expect((await accepted.json()).ranked.length).toBeLessThanOrEqual(5);
});

test("incomplete constraint response blocks clipboard and warns when telemetry is unavailable",async({page})=>{
  await page.goto("/");
  await page.getByTestId("tab-context").click();
  await page.route("**/api/compile",route=>route.fulfill({json:{
    text:"<ACTIVE_FACTS>synthetic</ACTIVE_FACTS>",tokens:10,max_tokens:300,count_mode:"estimated",
    missing_constraint_ids:["omitted-rule"],telemetry_recorded:false,blocks:[],omitted:[],deduplicated:[],
  }}));
  await page.getByTestId("compile-query").fill("synthetic");
  await page.getByTestId("run-compile").click();
  await expect(page.getByTestId("compile-incomplete-constraints")).toContainText("1 required");
  await expect(page.getByTestId("compile-telemetry-warning")).toBeVisible();
  await expect(page.getByTestId("copy-context")).toBeDisabled();
});
