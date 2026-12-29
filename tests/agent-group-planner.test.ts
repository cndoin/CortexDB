import { test } from "node:test";
import assert from "node:assert/strict";
import { choiceFor, createMemoryBatchPlan, createMemoryCommands, createMembershipOverview, initialDraft,
  parseMemoryDraft, parseMemoryStatus, reconcilePlan, sharedSpaces, withChoice,
  type GroupDraft, type MemoryDraft, type MemoryGroupStatus } from "../app/memory-group-model.js";

const base:GroupDraft={name:"lab",join:["codex"],leave:["cursor"],readers:["claude-code","deepseek-harness"]};
const draft:MemoryDraft={...initialDraft,groups:[base,{name:"film",join:["claude-code"],leave:[],readers:["gemini"]}]};
const status:MemoryGroupStatus={
  schema_version:1,scope:"resolved_profiles_only",
  groups:[{name:"lab",local_store:"present",members:[
    {agent:"codex",state:"matching"},{agent:"claude-code",state:"matching",access:"read-only"}
  ]}],
  agents:["codex","claude-code","cursor"].map(agent=>({agent:agent as "codex"|"claude-code"|"cursor",state:"present",private:"matching"}))
};
const plan=createMemoryBatchPlan(draft);
test("access choices are exclusive; no reader becomes a default Join on storage round-trip",()=>{
  assert.deepEqual(parseMemoryDraft(JSON.stringify(draft)),draft);
  assert.deepEqual(parseMemoryStatus(JSON.stringify(status)),status);
  assert.deepEqual(parseMemoryDraft(JSON.stringify({...draft,groups:[{name:"test",join:["codex"],leave:[]}]}))?.groups,
    [{name:"test",join:["codex"],leave:[]}]);
  for(const corrupt of [{readers:["codex"]},{readers:null},{writers:["cursor"]},{writers:["claude-code"]}]){
    assert.equal(parseMemoryDraft(JSON.stringify({...draft,groups:[{...base,...corrupt}]})),null);
  }
  for (const access of ["owner",1,null,false]) {
    const groups=[{name:"lab",members:[{agent:"claude-code",state:"matching",access}]}];
    assert.equal(parseMemoryStatus(JSON.stringify({...status,groups})),null);
  }
  assert.deepEqual(plan.operations.filter(o=>o.target==="claude-code"),[
    {action:"join",group:"lab",target:"claude-code",access:"read-only"},
    {action:"join",group:"film",target:"claude-code"}
  ]);
  assert.ok(plan.operations.every(o=>o.target!=="deepseek-harness"));
  const commands=createMemoryCommands(draft,"groups");
  assert.match(commands.preview,/export lab --target deepseek-harness --access read-only/);
  assert.doesNotMatch(commands.apply,/deepseek-harness/);
  assert.match(commands.apply,/join lab --target claude-code --access read-only/);
  const promoted=withChoice(base,"claude-code","writer");
  assert.equal(choiceFor(promoted,"claude-code"),"writer");
  assert.deepEqual(promoted.readers,["deepseek-harness"]);
  assert.equal(choiceFor(withChoice(promoted,"claude-code","none"),"claude-code"),"none");
});
test("only exact, verified operations leave the pending plan",()=>{
  const result=reconcilePlan(draft,plan,status);
  assert.equal(result.verified,3);
  assert.deepEqual(result.draft.groups[0],{name:"lab",join:[],leave:[],readers:["deepseek-harness"]});
  assert.deepEqual(result.draft.groups[1],draft.groups[1]);
  const changed={...draft,groups:[withChoice(base,"codex","leave")]};
  assert.equal(choiceFor(reconcilePlan(changed,plan,status).draft.groups[0],"codex"),"leave");
  const wrong={...status,groups:[{...status.groups[0],members:status.groups[0].members.map(m=>({...m,access:undefined}))}]};
  assert.equal(reconcilePlan(draft,plan,wrong).verified,2);
  assert.equal(reconcilePlan(draft,plan,{...status,agents:[]}).verified,0);
  assert.equal(reconcilePlan(draft,plan,{...status,scope:undefined}).verified,0);
});
test("only the direct intersection is shared; leaving breaks a direct edge",()=>{
  const summary=createMembershipOverview(draft,status);
  assert.deepEqual(sharedSpaces(summary,"codex","gemini"),[]);
  assert.deepEqual(sharedSpaces(summary,"codex","claude-code"),[
    {group:"lab",current:true,planned:true,from:"read-write",to:"read-only",manual:false}
  ]);
  const pending=sharedSpaces(summary,"deepseek-harness","codex")[0];
  assert.ok(!pending.current&&pending.manual&&pending.planned);
  const leave=createMembershipOverview({...initialDraft,groups:[withChoice(base,"codex","leave")]},status);
  const edge=sharedSpaces(leave,"codex","claude-code")[0];
  assert.ok(edge.current&&!edge.planned);
});
