import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { manage } from "../src/mcp/handlers.js";
import { MemoryService } from "../src/storage/service.js";

const now = Date.parse("2026-03-03T00:00:00Z");
const content = "Synthetic quartz observatory has a copper roof.";
const evidence = (at: unknown) => [{kind:"user",ref:"Synthetic confirmation",at}];

test("invalid candidate evidence cannot be normalized into a fresh approval", async () => {
  const service=new MemoryService({dbPath:":memory:"});
  try {
    const ctx={service,now};
    const request_id=randomUUID();
    const before=service.stats();
    for (const at of ["2026-02-30T00:00:00Z","2026-03-03T01:00:00","2026-03-02T24:00:00Z","2026-03-02T00:00:00+25:00",1]) {
      await assert.rejects(manage({op:"candidate_submit",content,request_id,evidence:evidence(at)},ctx),/Evidence date must be/);
    }
    assert.deepEqual(await manage({op:"candidate_list"},ctx),{entries:[],next:null});
    assert.deepEqual(service.stats(),before);
    const pending=await manage({op:"candidate_submit",content,request_id},ctx) as {id:string};
    for (const at of ["2026-02-30T00:00:00Z","2026-03-03T01:00:00"]) {
      await assert.rejects(manage({op:"candidate_review",id:pending.id,decision:"approve",evidence:evidence(at)},ctx),/Evidence date must be/);
    }
    assert.deepEqual(service.stats(),before);
    assert.equal((await manage({op:"candidate_review",id:pending.id,decision:"approve"},ctx) as {state:string}).state,"pending");
    // Valid offset represents the same UTC day and keeps the current
    // candidate semantics; no malformed date was silently repaired.
    const approved=await manage({op:"candidate_review",id:pending.id,decision:"approve",evidence:evidence("2026-03-03T07:00:00+08:00")},ctx) as {state:string};
    assert.equal(approved.state,"approved");
    assert.equal(service.stats().commits,before.commits+1);
    const dateOnly=await manage({op:"candidate_submit",content,request_id:randomUUID(),evidence:evidence("2026-03-02")},ctx) as {id:string};
    const list=await manage({op:"candidate_list"},ctx) as {entries:{id:string;evidence:{at:string}[]}[]};
    assert.equal(list.entries.find(entry=>entry.id===dateOnly.id)?.evidence[0]?.at,"2026-03-02T00:00:00.000Z");
  } finally {service.close();}
});

for (const TZ of ["UTC","Asia/Shanghai"]) {
  test("real stdio candidate date contract is host-independent in "+TZ, async () => {
    const dir=mkdtempSync(join(tmpdir(),"cortex-evidence-time-"));
    const client=new Client({name:"candidate-time-fixture",version:"1"});
    const args=process.env.CORTEXDB_MCP_TEST_DIST==="1"
      ? [fileURLToPath(new URL("../dist/mcp/server.js",import.meta.url))]
      : ["--import","tsx",fileURLToPath(new URL("../src/mcp/server.ts",import.meta.url))];
    const transport=new StdioClientTransport({command:process.execPath,args,
      env:{HOME:dir,USERPROFILE:dir,CORTEXDB_PATH:join(dir,"fixture.db"),CORTEXDB_READ_ONLY:"0",CORTEXDB_NEURAL:"0",TZ},stderr:"ignore"});
    const call=async(args:Record<string,unknown>)=>{
      const wire=await client.callTool({name:"memory_manage",arguments:args});
      return {error:wire.isError===true,body:JSON.parse((wire.content as {text:string}[])[0]!.text)};
    };
    try {
      await client.connect(transport);
      const current=new Date();
      // Pick a recent completed short month; its nonexistent last+1 day
      // would otherwise be rolled into the next month by Date.parse.
      let invalid="";
      for(let i=1;i<=3&&!invalid;i++){
        const end=new Date(Date.UTC(current.getUTCFullYear(),current.getUTCMonth()-i+1,0));
        if(end.getUTCDate()<31) invalid=end.toISOString().slice(0,8)+String(end.getUTCDate()+1).padStart(2,"0")+"T00:00:00Z";
      }
      assert.ok(invalid);
      const naive=new Date(Date.now()-3600000).toISOString().slice(0,-1);
      const before=await call({op:"stats"});
      const request_id=randomUUID();
      for(const at of [invalid,naive]){
        const rejected=await call({op:"candidate_submit",content,request_id,evidence:evidence(at)});
        assert.equal(rejected.error,true);
        assert.match(rejected.body.error,/Evidence date must be/);
      }
      const candidate=await call({op:"candidate_submit",content,request_id});
      assert.equal(candidate.error,false);
      for(const at of [invalid,naive]){
        const rejected=await call({op:"candidate_review",id:candidate.body.id,decision:"approve",evidence:evidence(at)});
        assert.equal(rejected.error,true);
        assert.match(rejected.body.error,/Evidence date must be/);
      }
      assert.deepEqual(await call({op:"stats"}),before);
      const approved=await call({op:"candidate_review",id:candidate.body.id,decision:"approve",evidence:evidence(new Date(Date.now()-1000).toISOString())});
      assert.equal(approved.error,false);
      assert.equal(approved.body.state,"approved");
      assert.equal((await call({op:"stats"})).body.commits,before.body.commits+1);
    }finally{await client.close();rmSync(dir,{recursive:true,force:true});}
  });
}
