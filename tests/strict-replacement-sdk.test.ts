import assert from "node:assert/strict";
import {test} from "node:test";
import {CortexClient,ProtocolError,type Transport} from "../src/sdk/client.js";

const receipt={id:"new",content:"Corrected fact",valid_from:"2026-12-27T12:00:00.000Z",memory_type:"SEMANTIC",
  superseded:["old"],source:"AI_INFERRED",commit:{id:4,hash:"hash"}};
function stub(value:unknown, sent:unknown[]):Transport {
  return {
    async request(method:string,params:unknown) {
      if(method==="initialize") return {protocolVersion:"2025-06-18",serverInfo:{name:"stub",version:"0.0.0"}};
      sent.push(params);
      return {content:[{type:"text",text:JSON.stringify(value)}]};
    },
    async notify(){},async close(){},
  } as Transport;
}
test("strict SDK refuses a receipt that does not prove requested replacements",async()=>{
  for(const value of [receipt,{...receipt,replacement_outcomes:[{id:"old",status:"historical_link"}]},
    {...receipt,replacement_outcomes:[{id:"other",status:"superseded"}]},
    {...receipt,superseded:[],replacement_outcomes:[{id:"old",status:"superseded"}]}]){
    const sent:unknown[]=[];
    const c=new CortexClient({transport:stub(value,sent)});
    await assert.rejects(c.write({content:"Corrected fact",replaces:["old"],strict_replaces:true}),ProtocolError);
    assert.equal(sent.length,1);
    await c.close();
  }
  const valid={...receipt,replacement_outcomes:[{id:"old",status:"superseded"}]};
  const sent:unknown[]=[];
  const c=new CortexClient({transport:stub(valid,sent)});
  await assert.rejects(c.write({content:"Corrected fact",replaces:["old","old"],strict_replaces:true}),/distinct/);
  assert.equal(sent.length,0);
  assert.deepEqual(await c.write({content:"Corrected fact",replaces:["old"],strict_replaces:true}),valid);
  assert.equal((sent[0] as {arguments:{strict_replaces:boolean}}).arguments.strict_replaces,true);
  await c.close();
});
