// Small, synthetic Chinese tutorial. Never open or import real client data.
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";

const samples=[
 ["","灵感收集 · 一周回顾",
   ["me","切换项目后经常要重新交代进度。"],
   ["mcp","可以把重要结论置顶，方便下次接着聊。"],
   ["me","下周优先优化项目切换，让每个空间保留各自的上下文。"],
   ["mcp","切换空间时只显示当前项目的记忆。"],
   ["me","验收时检查切回原项目后能否继续上次的讨论。"]],
 ["research","文献检索与证据核对",["kimi-code","整理了这一轮的研究主题。"],["hermes","按研究方法、数据来源和可复现性归类。"]],
 ["product","终端接入与安装体验",["codex","可以从一条安装命令开始。"],["gemini","补充 Windows 和 macOS 的操作差异。"]],
 ["atelier","图标与色彩探索",["deepseek-harness","使用同一色相的明暗对比区分层级。"],["minimax-code","试试清透的蓝紫色，配合低饱和的背景。"]],
 ["","本周工作安排",["me","周五之前整理好产品反馈和下周任务。"],["mcp","优先处理新手引导，其次优化移动端。"]],
 ["research","跨项目记忆的边界",["gemini","分别列出直接共享的组。"],["kimi-code","同一成员可以参与多个项目，内容按组保存。"]],
 ["product","记忆同步方案",["me","如何让两个项目共用同一个 Agent，又各自保留独立记忆？"],["codex","让每个项目使用独立的共享库。"],["deepseek-harness","我可以同时加入两个空间，分别读取对应项目的记忆。"]],
 ["atelier","CortexDB 新版设计",["me","这次的对话界面，我希望它看起来简单、舒服，用起来也更自然。"],["minimax-code","可以从三个层次来组织工作区。\n\n**空间**负责划分项目，**对话**保留每次讨论的上下文，**记忆**记录需要长期保留的结论。这样在不同项目之间切换时，不必重复交代背景。"],["me","如果 DeepSeek 同时参与设计和研发，两个项目会互相看到吗？"],["deepseek-harness","两个项目各自保存记忆。\n\n在「创意设计」里，我和 MiniMax Code 一起讨论界面。在「产品研发」里，我可以和 Codex 协作。只有你选中某段内容并复制到另一个空间时，才会在那里新增一份记录。"]]
];

export async function seedSample(port){
  const base="http://127.0.0.1:"+port;
  async function call(body){
    const response=await fetch(base+"/api/studio",{method:"POST",headers:{"Content-Type":"application/json",origin:base},
      body:JSON.stringify(body),redirect:"error",signal:AbortSignal.timeout(10000)});
    assert.ok(response.ok,"Sample initialization failed");
    return response.json();
  }
  const mode=await call({action:"mode"});
  assert.ok(mode.sample&&!mode.manager,"Refusing to seed a real library");
  for(const [index,[group,title,...turns]] of samples.entries()){
    const id="098ed07b-479a-47fd-877f-"+String(index+1).padStart(12,"0");
    if((await call({action:"list",group})).threads.some(item=>item.id===id))continue;
    await call({action:"start",id,title,request:randomUUID(),group,lines:turns.map(([author,text])=>({author,text}))});
    // Give the first newly created tutorial thread a real neighbourhood.
    // Never infer links from existing messages or copy across spaces.
    if(index===0){
      const {messages}=await call({action:"read",id,group});
      assert.equal(messages.length,turns.length);
      assert(messages.every((m,i)=>m.text===turns[i][1]));
      for(const [source,target,kind] of [[2,0,"CAUSED_BY"],[1,2,"SUPPORTS"],[2,3,"CONSTRAINED_BY"],[4,2,"SUPPORTS"]]){
        const response=await fetch(base+"/api/memories",{method:"POST",headers:{"Content-Type":"application/json",origin:base},
          body:JSON.stringify({action:"link",from:messages[source].id,to:messages[target].id,kind}),
          redirect:"error",signal:AbortSignal.timeout(10000)});
        assert(response.ok && (await response.json()).created,"Sample relationships failed");
      }
    }
    if(index>=samples.length-2)await call({action:"edit",id,group,pinned:true,version:0});
  }
}
