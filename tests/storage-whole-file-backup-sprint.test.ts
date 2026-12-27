import assert from "node:assert/strict";
import { it } from "node:test";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryService } from "../src/storage/service.js";
import { copyDatabase, inspectDatabase } from "../src/storage/maintenance.js";

it("encrypted backup and restore preserve current/historical receipts and reject a wrong key or tampered page", async (t) => {
  try { createRequire(import.meta.url).resolve("better-sqlite3-multiple-ciphers"); }
  catch { t.skip("Optional SQLite Multiple Ciphers driver is absent"); return; }
  const dir = mkdtempSync(join(tmpdir(),"cortex-encrypted-backup-"));
  const source = join(dir,"source.db");
  const snapshot = join(dir,"snapshot.db");
  const restored = join(dir,"restored.db");
  const damaged = join(dir,"tampered.db");
  const key = randomBytes(32);
  const newKey = randomBytes(32);
  const wrongKey = randomBytes(32);
  const text = "Synthetic version original for encrypted fixture";
  const input = { id:"one", content:text, request_id:"initial" };
  try {
    const service = new MemoryService({ dbPath:source, fileKey:key });
    let write;
    try {
      write = service.upsert(input);
      service.upsert({ id:"one", content:"synthetic updated version", request_id:"update" });
      assert.deepEqual(service.upsert(input), write);
      // Source is still open: exercise checkpoint-and-lock copy, including WAL.
      await copyDatabase(source,snapshot,{sourceFileKey:key});
      assert.equal(inspectDatabase(snapshot,key).ok,true);
      assert.equal(readFileSync(snapshot).includes(text),false);
      assert.throws(() => inspectDatabase(snapshot,wrongKey), /encrypted database/);
      await copyDatabase(snapshot,restored,{sourceFileKey:key,destinationFileKey:newKey});
      assert.equal(inspectDatabase(restored,newKey).ok,true);
      assert.throws(() => inspectDatabase(restored,key), /encrypted database/);
      const copy = new MemoryService({ dbPath:restored,fileKey:newKey });
      try {
        assert.equal(copy.store.getNode("one")?.content,"synthetic updated version");
        assert.deepEqual(copy.upsert(input),write);
        copy.rollback(copy.log(1)[0].id);
        assert.equal(copy.store.getNode("one")?.content,text);
        assert.deepEqual(copy.upsert(input),write);
        assert.throws(() => copy.upsert({ id:"one", content:"synthetic updated version", request_id:"update" }), /rolled-back write/);
      } finally { copy.close(); }
      assert.equal(service.store.getNode("one")?.content,"synthetic updated version");
    } finally { service.close(); }
    const bytes = readFileSync(snapshot);
    bytes[64] ^= 0x40; // page 1 ciphertext; authenticated page must not survive tampering.
    writeFileSync(damaged,bytes);
    const output = join(dir,"should-not-exist.db");
    await assert.rejects(copyDatabase(damaged,output,{sourceFileKey:key}));
    assert.equal(existsSync(output),false);
    assert.equal(readdirSync(dir).some(n=>n.startsWith(".cortexdb-")),false);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it("encrypted backup refuses a pinned WAL reader rather than publishing an incomplete snapshot", async (t) => {
  try { createRequire(import.meta.url).resolve("better-sqlite3-multiple-ciphers"); }
  catch { t.skip("Optional SQLite Multiple Ciphers driver is absent"); return; }
  const { openDatabase } = await import("../src/storage/database-connection.js");
  const dir = mkdtempSync(join(tmpdir(),"cortex-encrypted-wal-"));
  const source = join(dir,"source.db");
  const snapshot = join(dir,"snapshot.db");
  const key = randomBytes(32);
  const service = new MemoryService({ dbPath:source,fileKey:key });
  try {
    service.upsert({ id:"one",content:"synthetic initial fact" });
    const reader = openDatabase(source,{readonly:true,fileMustExist:true},key);
    try {
      reader.exec("BEGIN");
      assert.equal(reader.prepare("SELECT COUNT(*) FROM memory_nodes").pluck().get(),1);
      service.upsert({ id:"two",content:"synthetic new WAL fact" });
      await assert.rejects(copyDatabase(source,snapshot,{sourceFileKey:key}), /complete checkpoint/);
      assert.equal(existsSync(snapshot),false);
      assert.equal(readdirSync(dir).some(n=>n.startsWith(".cortexdb-")),false);
      assert.equal(reader.prepare("SELECT COUNT(*) FROM memory_nodes").pluck().get(),1);
      assert.equal(service.stats().nodes,2);
    } finally { reader.exec("ROLLBACK"); reader.close(); }
    await copyDatabase(source,snapshot,{sourceFileKey:key});
    const restored = new MemoryService({ dbPath:snapshot,fileKey:key });
    try { assert.equal(restored.stats().nodes,2); }
    finally { restored.close(); }
  } finally { service.close(); rmSync(dir,{recursive:true,force:true}); }
});
