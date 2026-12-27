import assert from "node:assert/strict";
import {test} from "node:test";
import { isInspectorLocalHost, isLocalWrite } from "../app/lib/local-write.js";
import { readInspectorJson, inspectorQuery, inspectorTopK, inspectorCompileOptions, InspectorRequestError } from "../app/lib/inspector-request.js";

const request=(body:string,headers:Record<string,string>={})=>new Request("http://127.0.0.1:3100/api/retrieve",{method:"POST",headers:{"content-type":"application/json",...headers},body});
test("local Inspector rejects rebound Host and foreign origin, retains loopback clients",()=>{
  assert.ok(isLocalWrite(request("{}"),"application/json"));
  assert.ok(isLocalWrite(request("{}",{host:"localhost:3100",origin:"http://localhost:3100"}),"application/json"));
  assert.equal(isLocalWrite(request("{}",{host:"attacker.invalid:3100",origin:"http://attacker.invalid:3100"}),"application/json"),false);
  assert.equal(isInspectorLocalHost(request("{}",{host:"localhost.evil.invalid"})),false);
  assert.equal(isLocalWrite(request("{}",{origin:"https://127.0.0.1:3100"}),"application/json"),false);
  assert.equal(isLocalWrite(request("{}",{"sec-fetch-site":"cross-site"}),"application/json"),false);
});
test("bounded JSON and strictly typed query options",async()=>{
  assert.deepEqual(await readInspectorJson(request('{"query":"测试"}')),{query:"测试"});
  for (const body of ["[]","null","false","{"]) await assert.rejects(readInspectorJson(request(body)),InspectorRequestError);
  await assert.rejects(readInspectorJson(request('{"query":"x"}',{"content-length":"999999"})),(e:unknown)=>e instanceof InspectorRequestError&&e.status===413);
  await assert.rejects(readInspectorJson(request(JSON.stringify({query:"a".repeat(65536)}))),(e:unknown)=>e instanceof InspectorRequestError&&e.status===413);
  for (const input of [{query:{}},{query:["x"]},{query:" "},{query:"x".repeat(8193)}]) assert.throws(()=>inspectorQuery(input),InspectorRequestError);
  assert.equal(inspectorQuery({query:" x "}),"x");
  for (const topK of [0,501,"10",2.5,null]) assert.throws(()=>inspectorTopK({topK}),InspectorRequestError);
  assert.equal(inspectorTopK({}),10);
  for (const max_tokens of [0,-1,2.5,"400",null,65537]) assert.throws(()=>inspectorCompileOptions({max_tokens}),InspectorRequestError);
  for (const guardrail_reserve of [-1,1.1,"0.4",null]) assert.throws(()=>inspectorCompileOptions({guardrail_reserve}),InspectorRequestError);
  assert.deepEqual(inspectorCompileOptions({max_tokens:100,guardrail_reserve:0}),{maxTokens:100,guardrailReserve:0});
});
