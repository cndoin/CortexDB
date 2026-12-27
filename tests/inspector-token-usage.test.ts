import assert from "node:assert/strict";
import {test} from "node:test";
import Database from "better-sqlite3";
import {readTokenUsage,recordTokenUsage,clearTokenUsage} from "../app/lib/token-usage.js";

test("token usage first read and empty reset do not create tables",()=>{
  const db=new Database(":memory:");
  try {
    const initial=readTokenUsage(db);
    assert.equal(initial.tokens,0);
    clearTokenUsage(db);
    assert.equal(db.prepare("SELECT count(*) FROM sqlite_master").pluck().get(),0);
  } finally {db.close();}
});
test("classifies new precise/estimated counts without inventing legacy provenance",()=>{
  const db=new Database(":memory:");
  try {
    const compilation={tokens:10,maxTokens:40,omitted:[],blocks:[{kind:"ACTIVE_FACTS",tokens:10}]};
    recordTokenUsage(db,compilation);
    recordTokenUsage(db,{...compilation,tokens:11},"tokenizer");
    recordTokenUsage(db,{...compilation,tokens:12,missingConstraintIds:["policy"]},"estimated");
    const usage=readTokenUsage(db);
    assert.equal(usage.compilations,3);
    assert.equal(usage.tokens,33);
    assert.equal(usage.incomplete,1);
    assert.equal(usage.tokenizerTokens,11);
    assert.equal(usage.estimatedTokens,12);
    assert.equal(usage.unclassifiedTokens,10);
    assert.equal(usage.byBlock.ACTIVE_FACTS,30);
    clearTokenUsage(db);
    assert.equal(readTokenUsage(db).compilations,0);
  } finally {db.close();}
});
test("overflow, malformed increment and inconsistent stored totals are not reported as successful",()=>{
  const db=new Database(":memory:");
  try {
    const compilation={tokens:10,maxTokens:40,omitted:[],blocks:[]};
    recordTokenUsage(db,compilation,"estimated");
    db.prepare("UPDATE inspector_token_usage SET total=? WHERE metric='tokens'").run(Number.MAX_SAFE_INTEGER);
    const before=readTokenUsage(db);
    assert.throws(()=>recordTokenUsage(db,compilation,"estimated"),/cannot be safely incremented/);
    assert.deepEqual(readTokenUsage(db),before);
    assert.throws(()=>recordTokenUsage(db,{...compilation,tokens:NaN}),/Invalid/);
    db.prepare("UPDATE inspector_token_usage SET total=? WHERE metric='estimatedTokens'").run(Number.MAX_SAFE_INTEGER);
    db.prepare("UPDATE inspector_token_usage SET total=? WHERE metric='tokenizerTokens'").run(1);
    // A stronger malformed overall count, direct corruption simulation:
    db.prepare("UPDATE inspector_token_usage SET total=0 WHERE metric='tokens'").run();
    assert.throws(()=>readTokenUsage(db),/inconsistent/);
  } finally {db.close();}
});
