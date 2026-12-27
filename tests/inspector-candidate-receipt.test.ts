import assert from "node:assert/strict";
import { test } from "node:test";
import { candidateDecision, candidatePage } from "../app/lib/candidate-review-result.js";

const id="00000000-0000-4000-8000-000000000001";
const other="00000000-0000-4000-8000-000000000002";
const now=new Date().toISOString();
const pending={id,state:"pending",node_id:null,created_at:now,content:"A candidate"};
test("candidate review only acknowledges matching final decisions with usable receipts",()=>{
  assert.equal(candidateDecision({},id,"approve"),null);
  assert.equal(candidateDecision({state:"approved"},id,"approve"),null);
  const approved={id,state:"approved",node_id:"node-1",created_at:now,reviewed_at:now};
  assert.deepEqual(candidateDecision(approved,id,"approve"),{status:"saved"});
  assert.equal(candidateDecision(approved,other,"approve"),null);
  assert.equal(candidateDecision({...approved,node_id:null},id,"approve"),null);
  assert.equal(candidateDecision({...approved,reviewed_at:"broken"},id,"approve"),null);
  assert.equal(candidateDecision(approved,id,"reject"),null);
  assert.deepEqual(candidateDecision({...approved,state:"rejected",node_id:null},id,"reject"),{status:"saved"});
  assert.deepEqual(candidateDecision({...pending,reason:"Newer conflict",reason_code:"newer_authoritative_conflict"},id,"approve"),
    {status:"pending",reason:"Newer conflict",reasonCode:"newer_authoritative_conflict"});
});

test("candidate list rejects wrong state, invalid pagination and malformed entries",()=>{
  assert.deepEqual(candidatePage({entries:[pending],next:null},"pending",""),{entries:[pending],next:null});
  assert.equal(candidatePage({entries:[pending],next:other},"pending",""),null);
  assert.equal(candidatePage({entries:[pending],next:null},"approved",""),null);
  assert.equal(candidatePage({entries:[pending,pending],next:null},"pending",""),null);
  assert.equal(candidatePage({entries:[pending],next:null},"pending",other),null);
  assert.equal(candidatePage({entries:[{...pending,evidence:[null]}],next:null},"pending",""),null);
  assert.equal(candidatePage({entries:[{...pending,task:{id,stage:"unknown"}}],next:null},"pending",""),null);
  assert.deepEqual(candidatePage({entries:[{id,state:"approved",node_id:null,created_at:now}],next:null},"approved",""),
    {entries:[{id,state:"approved",node_id:null,created_at:now}],next:null});
});
