import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { ACTIVITY_BANDS, readActivityDistribution, parseActivityDistribution } from "../app/lib/activity-distribution.js";

const now = Date.parse("2026-12-27T03:00:00.000Z");

function fixture(svc: MemoryService) {
  const db = svc.store.db;
  const add = db.prepare("INSERT INTO memory_commits(hash,message,created_at) VALUES (?, ?, ?)");
  const op = db.prepare("INSERT INTO commit_ops(commit_id,seq,op,target_kind,target_id,before_json) VALUES (?, ?, 'test','node','synthetic', 'private content never returned')");
  let i = 0;
  return (date: string, operations = 0) => db.transaction(() => {
    const id = add.run(`test-${i++}`,"private commit message never returned",date).lastInsertRowid;
    for (let seq = 0; seq < operations; seq++) op.run(id, seq);
    return id;
  })();
}

test("all seven operation bands, counts, exact UTC boundaries and exclusion states reconcile to full ledger", () => {
  const svc = new MemoryService({dbPath: ":memory:"});
  try {
    const insert = fixture(svc);
    // Every band boundary, and more than the recent-commit 40-row limit.
    const sizes = [0, 1, 2, 4, 5, 9, 10, 24, 25, 99, 100, 123];
    for (const size of sizes) insert("2026-12-21T00:00:00.000Z", size);
    for (let i = 0; i < 45; i++) insert("2026-12-25T12:00:00.000Z", 1);
    insert("2026-12-28T02:30:00+08:00", 5); // future UTC: Dec 27 18:30
    insert("2026-12-28T00:00:00+08:00", 5); // future UTC: Dec 27 16:00
    insert("2026-12-27T11:00:00+08:00", 10); // exactly as-of
    insert("2026-12-27T11:00:00.001+08:00", 99); // future by 1ms
    insert("2026-12-27T02:59:59.999Z", 2); // before as-of by 1ms
    insert("2026-12-22T00:00:00+08:00", 4); // Dec 21
    insert("2026-12-22T00:00:00.1-03:00", 1); // Dec 22
    insert("2026-12-22T00:00:00.01Z", 1);
    insert("2026-12-20T23:59:59.999Z", 7); // before window
    insert("2026-12-21T00:00:00.000+00:00", 1); // exactly at start
    const invalid = ["broken", "now", "12:00:00", "2026-02-30T00:00:00Z", "2026-12-27T24:00:00Z", "2026-12-27T02:00:00", "2026-12-27T02:00:00.XZ", "2026-12-27T02:00:00+99:00", "2026-12-27", "2026-12-27T02:00:00.1234Z"];
    for (const date of invalid) insert(date, 1);
    const before = svc.stats();
    const data = readActivityDistribution(svc.store.db, 7, now);
    assert.equal(data.start,"2026-12-21T00:00:00.000Z");
    assert.deepEqual(data.columns.map(c=>c.partial),[false,false,false,false,false,false,true]);
    assert.deepEqual(data.rows.map(({min,max})=>({min,max})), ACTIVITY_BANDS);
    assert.deepEqual(data.rows.map(r=>r.cells[0]),[
      {commits:1,operations:0},{commits:2,operations:2},{commits:3,operations:10},
      {commits:2,operations:14},{commits:2,operations:34},{commits:2,operations:124},{commits:2,operations:223}
    ]);
    assert.deepEqual(data.rows[1].cells[4], {commits:45,operations:45});
    assert.deepEqual(data.rows[1].cells[1], {commits:2,operations:2});
    assert.deepEqual(data.rows[2].cells[6], {commits:1,operations:2});
    assert.deepEqual(data.rows[4].cells[6], {commits:1,operations:10});
    assert.deepEqual(data.rows[6].cells[6], {commits:0,operations:0});
    assert.deepEqual(data.excluded, {beforeWindow:1, future:3, malformed:invalid.length});
    assert.equal(data.ledgerCommits, before.commits);
    assert.equal(data.totals.commits, data.ledgerCommits - 1 - 3 - invalid.length);
    assert.equal(data.totals.operations, sizes.reduce((a,b)=>a+b,0) + 45 + 10+2+4+1+1+1);
    assert.deepEqual(svc.stats(),before);
    assert.equal(JSON.stringify(data).includes("private"),false);
    assert.deepEqual(parseActivityDistribution(data,7),data);
    assert.equal(parseActivityDistribution(data,30),null);
    const long = readActivityDistribution(svc.store.db, 30, now);
    assert.equal(long.columns.length,30);
    assert.equal(long.rows.length,7);
    assert.deepEqual(long.excluded,{beforeWindow:0,future:3,malformed:invalid.length});
    assert.equal(long.totals.commits,data.totals.commits+1);
    assert.equal(long.totals.operations,data.totals.operations+7);
    assert.deepEqual(parseActivityDistribution(long,30),long);
  } finally { svc.close(); }
});

test("empty ledger means zero cells; parser refuses inconsistent totals, illegal rows and unknown partial state", () => {
  const svc = new MemoryService({dbPath:":memory:"});
  try {
    const data=readActivityDistribution(svc.store.db,7,now);
    assert.equal(data.rows.every(row=>row.cells.every(c=>c.commits===0&&c.operations===0)), true);
    assert.deepEqual(data.totals,{commits:0,operations:0});
    assert.equal(data.ledgerCommits,0);
    assert.deepEqual(parseActivityDistribution(data,7),data);
    const mutate = (fn: (draft: typeof data)=>unknown) => { const draft=structuredClone(data); fn(draft); return parseActivityDistribution(draft,7); };
    assert.equal(mutate(d=>d.columns[0].partial=true),null);
    assert.equal(mutate(d=>d.rows[1].cells[0].commits=1),null);
    assert.equal(mutate(d=>d.rows[0].cells[0].operations=1),null);
    assert.equal(mutate(d=>{d.rows[2].cells[0]={commits:1,operations:5};d.totals={commits:1,operations:5};d.ledgerCommits=1;}),null);
    assert.equal(mutate(d=>d.excluded.future=1),null);
    assert.equal(mutate(d=>d.rows[0].cells.pop()),null);
    assert.equal(mutate(d=>d.columns.reverse()),null);
    assert.throws(()=>readActivityDistribution(svc.store.db,7,NaN));
  } finally {svc.close();}
});

test("GET exposes selected DB counts, no-store and a strict days allowlist, and fails visibly if ledger becomes unreadable", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = mkdtempSync(join(tmpdir(), "cortex-distribution-"));
  const oldPath = process.env.CORTEXDB_PATH;
  const oldEncrypt = process.env.CORTEXDB_ENCRYPT;
  const dbPath = join(path, "selected.db");
  process.env.CORTEXDB_PATH = dbPath;
  delete process.env.CORTEXDB_ENCRYPT;
  let writer: MemoryService | undefined;
  try {
    writer = new MemoryService({dbPath});
    fixture(writer)(new Date(Date.now() - 1_000).toISOString(), 4);
    const { GET } = await import("../app/api/activity-distribution/route.js");
    const { getService } = await import("../app/lib/service.js");
    const request = (days: string) => new Request(`http://localhost/api/activity-distribution?days=${days}`);
    const invalid = GET(request("8"));
    assert.equal(invalid.status,400);
    assert.equal(invalid.headers.get("Cache-Control"),"no-store");
    const response = GET(request("30"));
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Cache-Control"),"no-store");
    const data = parseActivityDistribution(await response.json(),30);
    assert.ok(data);
    assert.deepEqual(data.totals,{commits:1,operations:4});
    assert.equal(data.ledgerCommits,1);
    assert.equal(data.rows[2].cells.reduce((n,c)=>n+c.commits,0),1);
    // A missing/closed ledger cannot be represented as a valid all-zero chart.
    getService().close();
    const failed = GET(request("7"));
    assert.equal(failed.status,503);
    assert.equal(failed.headers.get("Cache-Control"),"no-store");
    assert.equal(parseActivityDistribution(await failed.json(),7),null);
  } finally {
    writer?.close();
    delete (globalThis as {__cortexService?: MemoryService}).__cortexService;
    if (oldPath === undefined) delete process.env.CORTEXDB_PATH; else process.env.CORTEXDB_PATH=oldPath;
    if (oldEncrypt === undefined) delete process.env.CORTEXDB_ENCRYPT; else process.env.CORTEXDB_ENCRYPT=oldEncrypt;
    rmSync(path,{recursive:true,force:true});
  }
});
