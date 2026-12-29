"use client";

import {useEffect, useRef, useState} from "react";
import {X} from "lucide-react";
import type {Locale} from "./i18n";
import MemoryGroupOverview from "./memory-group-overview";
import {agentLabel, choiceFor, withChoice, type GroupDraft, type MemberChoice} from "./memory-group-model";

const agents = ["codex", "claude-code", "deepseek-harness"] as const;
const initial: GroupDraft[] = [
  {name:"modeling", join:["codex"], readers:["claude-code"], leave:[]},
  {name:"research", join:["claude-code"], readers:["deepseek-harness"], leave:[]},
];

/** Separate transient state. No access to a live plan, local storage or a manager token. */
export default function MemoryGroupExample({locale}:{locale:Locale}) {
  const zh = locale === "zh";
  const dialog = useRef<HTMLDialogElement>(null);
  const [groups,setGroups] = useState<GroupDraft[]|null>(null);
  const visible = groups !== null;

  useEffect(() => {
    if (visible && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [visible]);

  return <>
    <button type="button" aria-haspopup="dialog" data-testid="memory-example-open" onClick={()=>setGroups(initial)}>
      {zh?"试用双组示例":"Try a two-group example"}
    </button>
    {groups && <dialog className="mg-example" ref={dialog} aria-labelledby="memory-example-title"
      onClose={()=>setGroups(null)}>
      <div className="mg-workspace">
        <div className="mg-row">
          <h2 id="memory-example-title">{zh?"交叉记忆示例":"Sharing example"}</h2>
          <button type="button" className="mg-remove" aria-label={zh?"关闭示例":"Close example"}
            onClick={()=>dialog.current?.close()}><X size={18} aria-hidden="true"/></button>
        </div>
        <div className="mg-card">
          <p>{zh?"试着让 Claude Code 在 modeling 中也能写入，再到下方比较 Codex 和 DeepSeek Harness。":"Give Claude Code write access in modeling. Then compare Codex with DeepSeek Harness below."}</p>
          <p className="mg-hint">{zh?"只在此窗口中演示。关闭后即清空，你的草稿和本机配置保持原样。":"Changes stay in this example until you close it. Your draft and local profiles stay untouched."}</p>
          <table className="mg-table">
            <caption className="sr-only">{zh?"示例权限":"Example access"}</caption>
            <thead><tr><th scope="col">Agent</th>{groups.map(g=><th key={g.name} scope="col">{g.name}</th>)}</tr></thead>
            <tbody>{agents.map(id=><tr key={id}>
              <th scope="row">{agentLabel(id)}</th>
              {groups.map(g=>{
                const choice=choiceFor(g,id);
                return <td key={g.name} data-role={choice}>
                  <select aria-label={g.name+" "+agentLabel(id)} value={choice}
                    onChange={event=>{
                      const next=event.target.value as MemberChoice;
                      setGroups(groups.map(item=>item===g?withChoice(item,id,next):item));
                    }}>
                    <option value="none">{zh?"未加入":"Off"}</option>
                    <option value="reader">{zh?"只读":"Read"}</option>
                    <option value="join">{zh?"读写":"R/W"}</option>
                  </select>
                </td>;
              })}
            </tr>)}</tbody>
          </table>
          <button type="button" className="mg-example-reset" onClick={()=>setGroups(initial)}>{zh?"重置示例":"Reset example"}</button>
        </div>
        <MemoryGroupOverview locale={locale} draft={{version:1,groups,private:[]}} status={null} agents={agents}/>
      </div>
    </dialog>}
  </>;
}
