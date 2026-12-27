import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TenantAccess } from "../src/mcp/tenancy.js";
import { startRestServer } from "../src/mcp/rest.js";

test("a linked audit destination is refused before a project write and can recover after safe rotation", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "project-audit-linked-"));
  const config = join(dir, "tenancy.json");
  const audit = join(dir, "audit.jsonl");
  const sentinel = join(dir, "unrelated-synthetic.txt");
  const token = randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(token).digest("hex");
  const contents = "synthetic file not intended as a log\n";
  writeFileSync(sentinel, contents);
  linkSync(sentinel, audit);
  writeFileSync(config, JSON.stringify({ root:"./stores", auditLog:"./audit.jsonl", projects:[{
    tenant:"demo",project:"one",tokens:[{sha256:digest,role:"writer"}]
  }]}));
  const tenancy = new TenantAccess(config, {});
  let rest: Awaited<ReturnType<typeof startRestServer>> | undefined;
  try {
    rest = await startRestServer({ port:0, tenancy });
    const write = async () => {
      const response = await fetch(`http://127.0.0.1:${rest!.port}/v1/write`, {
        method:"POST", headers:{authorization:`Bearer ${token}`,"content-type":"application/json"},
        body:JSON.stringify({content:"synthetic permitted fact",request_id:"audit-retry"})
      });
      return {status:response.status, body:await response.text()};
    };
    const denied = await write();
    assert.equal(denied.status, 500, denied.body);
    assert.equal(readFileSync(sentinel,"utf8"),contents);
    assert.equal(existsSync(join(dir,"stores")),false);
    unlinkSync(audit);
    const allowed=await write();
    assert.equal(allowed.status,200,allowed.body);
    const replay=await write();
    assert.equal(replay.status,200,replay.body);
    assert.deepEqual(JSON.parse(replay.body).result.commit,JSON.parse(allowed.body).result.commit);
    const log=readFileSync(audit,"utf8");
    const events=log.trim().split("\n").map(line=>JSON.parse(line));
    assert.equal(events.filter(e=>e.stage==="started").length,2);
    assert.equal(events.filter(e=>e.stage==="returned").length,2);
    assert.ok(!log.includes(token)&&!log.includes(digest)&&!log.includes("synthetic permitted fact"));
    assert.equal(readFileSync(sentinel,"utf8"),contents);
  }finally{
    await rest?.close(); await tenancy.close(); rmSync(dir,{recursive:true,force:true});
  }
});

import { symlinkSync, renameSync } from "node:fs";
import { ProjectAudit } from "../src/mcp/project-audit.js";

test("symbolic aliases are not followed and post-commit audit failures cannot turn a committed mutation into a retry", async t => {
  const dir = mkdtempSync(join(tmpdir(), "project-audit-rotate-"));
  const audit = join(dir,"audit.jsonl"), archived = join(dir,"rotated.jsonl"), sentinel = join(dir,"sentinel");
  const original = "unrelated synthetic sentinel\n";
  writeFileSync(sentinel,original);
  const writer = {tenant:"demo",project:"one",role:"writer" as const,credential:"f".repeat(64)};
  const logger = new ProjectAudit(audit);
  try {
    try { symlinkSync(sentinel,audit,"file"); } catch (error) {
      if (process.platform==="win32" && ["EPERM","EACCES","ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        t.diagnostic("Windows symlinks unavailable; hardlink REST test still runs");
      } else throw error;
    }
    if (existsSync(audit)) {
      await assert.rejects(logger.run(writer,"mcp","memory_write",true,async()=>{
        assert.fail("mutator must not run with symbolic audit alias");
      }), /audit log unavailable/);
      assert.equal(readFileSync(sentinel,"utf8"),original);
      unlinkSync(audit);
    }
    const receipt = {commit:{id:1,hash:"000001-00000000"}};
    let writes = 0;
    const result = await logger.run(writer,"rest","memory_write",true,async()=>{
      writes++;
      renameSync(audit,archived);
      linkSync(sentinel,audit);
      return receipt;
    });
    assert.deepEqual(result,receipt);
    assert.equal(writes,1);
    assert.equal(readFileSync(sentinel,"utf8"),original);
    const started=readFileSync(archived,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    assert.equal(started.length,1);
    assert.equal(started[0].stage,"started");
    unlinkSync(audit);
    await logger.run(writer,"rest","memory_write",true,async()=>receipt);
    const restored=readFileSync(audit,"utf8").trim().split("\n").map(line=>JSON.parse(line));
    assert.deepEqual(restored.map(e=>e.stage),["started","returned"]);
    assert.deepEqual(restored[1].commit,receipt.commit);
  }finally{rmSync(dir,{recursive:true,force:true})}
});
