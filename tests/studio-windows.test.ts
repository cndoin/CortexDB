import {test} from "node:test";
import assert from "node:assert/strict";
import {foreignLauncher} from "../scripts/studio-check-clients.mjs";

test("Windows path review distinguishes another Studio installation from a changed policy",()=>{
  const node="D:/CortexDB/runtime/node.exe";
  const server="D:/CortexDB/runtime/node_modules/@cndoin/cortexdb/dist/mcp/server.js";
  const existing={command:node,args:[server],env:{CORTEXDB_READ_ONLY:"1"}};
  assert.equal(foreignLauncher(existing,node,server),false);
  assert.equal(foreignLauncher({command:node.toLowerCase(),args:[server.replaceAll("/","\\")]},node,server),false);
  assert.equal(foreignLauncher({command:node,args:["D:/old/dist/mcp/server.js"]},node,server),true);
  assert.equal(foreignLauncher({command:["D:/Node/node.exe",server]},node,server),true);
  assert.equal(foreignLauncher({command:["D:/工具/Node/node.exe",server]},node,server),true);
  for(const value of [undefined,null,{command:"node",args:[server]},{command:"D:/other.exe",args:[server]},
    {command:node,args:["C:/unrelated.js"]},{command:node,args:["C:/temp/dist/mcp/server.js","--external"]},
    {command:node,args:[null]},{command:"D:/other/node.exe",args:["dist/mcp/server.js"]}]){
    assert.equal(foreignLauncher(value,node,server),false);
  }
});
