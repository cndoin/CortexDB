import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryService } from "../src/storage/service.js";
import { readActivityHeatmap, parseActivityHeatmap, activityLevel, relativeActivityLevel, logarithmicActivityLevel, heatmapBands, heatmapLevel } from "../app/lib/activity-heatmap.js";

test("heatmap reads the full ledger in UTC, separates operations from commits, marks future hours and leaves history intact", () => {
  const svc = new MemoryService({dbPath:":memory:"});
  try {
    const db=svc.store.db;
    const add=db.prepare("INSERT INTO memory_commits(hash,message,created_at) VALUES (?, ?, ?)");
    const op=db.prepare("INSERT INTO commit_ops(commit_id,seq,op,target_kind,target_id) VALUES (?, ?, 'test','node','synthetic')");
    const current=add.run("test1","synthetic","2026-12-27T10:30:00+08:00").lastInsertRowid;
    op.run(current,0); op.run(current,1);
    add.run("test2","synthetic","2026-12-27T02:50:00.000Z");
    for(let i=0;i<45;i++) add.run("prior"+i,"synthetic","2026-12-21T00:00:00.000Z");
    add.run("old","synthetic","2026-12-20T23:59:59.999Z");
    add.run("future","synthetic","2026-12-27T04:00:00.000Z");
    add.run("broken","synthetic","not a timestamp");
    const now=Date.parse("2026-12-27T03:00:00.000Z");
    const before=svc.stats();
    const data=readActivityHeatmap(db,7,now);
    assert.equal(data.start,"2026-12-21T00:00:00.000Z");
    assert.equal(data.cells.length,168);
    assert.deepEqual(data.cells[0],{commits:45,operations:0});
    assert.deepEqual(data.cells[6*24+2],{commits:2,operations:2});
    assert.deepEqual(data.cells[6*24+3],{commits:0,operations:0});
    assert.equal(data.cells[6*24+4],null);
    assert.equal(data.unplaced,1);
    assert.deepEqual(svc.stats(),before);
    assert.deepEqual(parseActivityHeatmap(data,7),data);
    assert.equal(parseActivityHeatmap(data,30),null);
    assert.equal(readActivityHeatmap(db,30,now).cells.length,720);
    assert.equal(readActivityHeatmap(db,30,now).cells.filter(c=>c!==null).reduce((sum,c)=>sum+c!.commits,0),48);
    assert.equal(parseActivityHeatmap({...data,cells:data.cells.slice(1)},7),null);
    const cells=[...data.cells];cells[0]={commits:0,operations:1};
    assert.equal(parseActivityHeatmap({...data,cells},7),null);
    cells[0]={commits:1,operations:1};cells[167]={commits:1,operations:1};
    assert.equal(parseActivityHeatmap({...data,cells},7),null);
  } finally { svc.close(); }
});

test("empty ledger and fixed intensity thresholds do not imply activity",()=>{
  const svc=new MemoryService({dbPath:":memory:"});
  try {
    const data=readActivityHeatmap(svc.store.db,7,Date.parse("2026-12-27T23:59:59Z"));
    assert.equal(data.cells.every(c=>c?.commits===0&&c?.operations===0),true);
    assert.deepEqual([0,1,2,3,4,5,6,7,8,9,10,999].map(activityLevel),[0,1,2,3,3,4,4,5,5,6,7,7]);
    assert.deepEqual([0,1,10,20,30,40,50,60,70].map(n=>relativeActivityLevel(n,70)),[0,1,1,2,3,4,5,6,7]);
  } finally {svc.close();}
});

test("linear and logarithmic bands truthfully describe every integer color, including empty levels",()=>{
  for (const peak of [0,1,5,7,12,112,999,4097]) {
    for (const scale of ["relative","log"] as const) {
      const bands=heatmapBands(peak,scale);
      assert.deepEqual(bands[0],[0,0]);
      for(let n=0;n<=peak;n++) {
        const level=heatmapLevel(n,peak,scale);
        assert.ok(bands[level] && n>=bands[level]![0] && n<=bands[level]![1], String({n,peak,scale,level}));
        assert.equal(bands.filter(b=>b&&n>=b[0]&&n<=b[1]).length,1);
      }
    }
  }
  assert.ok(logarithmicActivityLevel(10,1000)>relativeActivityLevel(10,1000));
  assert.equal(logarithmicActivityLevel(1000,1000),7);
  assert.equal(logarithmicActivityLevel(0,1000),0);
  const bands=heatmapBands(Number.MAX_SAFE_INTEGER,"log");
  assert.equal(bands[7]?.[1],Number.MAX_SAFE_INTEGER);
});

test("malformed-only aggregation counts commits but never attributes their operations to an hour",()=>{
  const svc=new MemoryService({dbPath:":memory:"});
  try {
    const db=svc.store.db;
    const add=db.prepare("INSERT INTO memory_commits(hash,message,created_at) VALUES (?, ?, ?)");
    const op=db.prepare("INSERT INTO commit_ops(commit_id,seq,op,target_kind,target_id) VALUES (?, ?, 'test','node','synthetic')");
    const timestamps=["now","2026-02-30T00:00:00Z","2026-12-27T02:00:00","2026-12-27T11:00:00.001+08:00"];
    timestamps.forEach((date,i)=>{
      const id=add.run("malformed-only-"+i,"synthetic",date).lastInsertRowid;
      op.run(id,0);op.run(id,1);
    });
    const now=Date.parse("2026-12-27T03:00:00.000Z");
    for(const days of [7,30] as const){
      const h=readActivityHeatmap(db,days,now);
      assert.equal(h.unplaced,3);
      assert.equal(h.cells.every(cell=>cell===null||(cell.commits===0&&cell.operations===0)),true);
      assert.equal(h.cells.filter(cell=>cell!==null).length,(days-1)*24+4);
      assert.deepEqual(parseActivityHeatmap(h,days),h);
    }
  } finally {svc.close();}
});
