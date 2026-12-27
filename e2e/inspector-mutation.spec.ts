import { expect, test } from "@playwright/test";

test("every Inspector memory write and link requires same-origin JSON and rejects requests without side effects", async ({ page, request }) => {
  await page.goto("/");
  const base = new URL(page.url()).origin;
  const foreign = new URL(base);
  foreign.port = foreign.port === "3196" ? "3195" : "3196";
  const read = async () => (await request.get("/api/memories")).json();
  const before = await read();
  const write = { content: "Synthetic same-origin boundary test memory", source: "USER_STATED" };
  const link = { action: "link", from: "mem_noise_1", to: "mem_noise_2", kind: "CAUSED_BY" };
  const badHeaders: Record<string, string>[] = [
    { origin: foreign.origin, "content-type": "application/json" },
    { origin: base, "content-type": "text/plain" },
    { origin: base, "content-type": "application/json", "sec-fetch-site": "cross-site" },
  ];
  for (const data of [write, link]) {
    for (const headers of badHeaders) {
      const blocked = await request.post("/api/memories", { headers, data: JSON.stringify(data) });
      expect(blocked.status()).toBe(415);
    }
  }
  // Actual browser request: a JSON-shaped string with text/plain is still not an authorized mutation.
  const browserBlocked = await page.evaluate(async body => (await fetch("/api/memories", {
    method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(body),
  })).status, write);
  expect(browserBlocked).toBe(415);
  const after = await read();
  expect(after.stats).toEqual(before.stats);
  expect(after.nodes.map((node: { id: string }) => node.id)).toEqual(before.nodes.map((node: { id: string }) => node.id));
  expect(after.edges).toEqual(before.edges);

  // Legitimate same-origin browser JSON writes and links still work.
  const created = await page.evaluate(async body => {
    const response = await fetch("/api/memories", {
      method: "POST", headers: { "content-type": "application/json; charset=UTF-8" }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }, write);
  expect(created.status).toBe(200);
  expect(typeof created.data.id).toBe("string");
  const connected = await request.post("/api/memories", {
    headers: { origin: base, "content-type": "application/json" },
    data: { action: "link", from: created.data.id, to: "mem_noise_1", kind: "CAUSED_BY" },
  });
  expect(connected.status()).toBe(200);
  const final = await read();
  expect(final.nodes.some((node: { id: string; content: string }) => node.id === created.data.id && node.content === write.content)).toBe(true);
  expect(final.edges.some((edge: { from: string; to: string; kind: string }) => edge.from === created.data.id && edge.to === "mem_noise_1" && edge.kind === "CAUSED_BY")).toBe(true);
});

test("the other explicit Inspector mutation routes still reject foreign origins and wrong media types", async ({ page, request }) => {
  await page.goto("/");
  const origin = new URL(page.url()).origin;
  const foreign = new URL(origin);
  foreign.port = foreign.port === "3196" ? "3195" : "3196";
  const before = await (await request.get("/api/memories")).json();
  const cases = [
    { path: "/api/commits", method: "POST", data: '{"action":"rollback","commit_id":1}' },
    { path: "/api/conflicts", method: "PUT", data: '{"entities":[]}' },
    { path: "/api/token-usage", method: "POST", data: '{}' },
    { path: "/api/database-status", method: "POST", data: '{}' },
    { path: "/api/candidate-review", method: "POST", data: '{}' },
    { path: "/api/policies", method: "POST", data: '{}' },
    { path: "/api/models", method: "POST", data: '{}' },
    { path: "/api/portability", method: "POST", data: '{}', media: "application/octet-stream" },
  ];
  for (const item of cases) {
    for (const headers of [
      { origin: foreign.origin, "content-type": item.media ?? "application/json" },
      { origin, "content-type": "text/plain" },
    ]) {
      const response = await request.fetch(item.path, { method: item.method, data: item.data, headers });
      expect([403, 415], item.path + " must reject the request before mutation").toContain(response.status());
    }
  }
  const after = await (await request.get("/api/memories")).json();
  expect(after.stats).toEqual(before.stats);
  expect(after.edges).toEqual(before.edges);
});
