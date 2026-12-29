"use client";

import { useState } from "react";
import { Lock, Users, Copy, Check } from "lucide-react";
import type { Locale } from "./i18n.js";
import { isValidMemoryGroupName } from "../src/cli/memory-group-name.js";

/** Deliberately generates commands only. The browser cannot change a native
 * Agent's config or switch the current server's database. */
const targets = [
  ["codex", "Codex"], ["claude-code", "Claude Code"], ["deepseek-harness", "DeepSeek Harness"],
  ["hermes", "Hermes"], ["gemini", "Gemini CLI"], ["cursor", "Cursor"],
  ["claude-desktop", "Claude Desktop"], ["qwen-code", "Qwen Code"], ["opencode", "OpenCode V2"],
  ["windsurf", "Windsurf"], ["devin", "Devin"], ["cline", "Cline"], ["roo-code", "Roo Code"],
  ["copilot", "Copilot CLI"], ["continue", "Continue"], ["kiro", "Kiro"], ["openclaw", "OpenClaw"],
  ["langchain", "LangChain"], ["continue-cli", "Continue CLI"], ["opencode-v1", "OpenCode V1"],
] as const;
const manual = new Set<string>(["deepseek-harness", "hermes", "openclaw", "langchain", "continue-cli", "opencode-v1"]);

export default function MemoryScopePanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [shared, setShared] = useState(false);
  const [group, setGroup] = useState("");
  const [selected, setSelected] = useState<string[]>(["codex"]);
  const [copied, setCopied] = useState<"preview"|"apply"|"inspect"|null>(null);
  const valid = !shared || isValidMemoryGroupName(group);
  const scope = shared ? `--share-group ${group}` : "--isolated";
  const selectedTargets = targets.filter(([id]) => selected.includes(id));
  const commands = valid && selectedTargets.length > 0 ? selectedTargets.map(([id]) => manual.has(id)
    ? `cortexdb mcp-config --target ${id} ${scope} --core-tools`
    : `cortexdb install --target ${id} ${scope} --dry-run`).join("\n") : "";
  const apply = valid ? selectedTargets.filter(([id]) => !manual.has(id)).map(([id]) =>
    `cortexdb install --target ${id} ${scope}\ncortexdb doctor --target ${id} ${scope}`).join("\n\n") : "";
  const inspect = valid ? shared && selected.length ? `cortexdb ui --share-group ${group}` :
    selectedTargets.map(([id]) => `cortexdb ui --target ${id} --isolated`).join("\n") : "";
  const copy = async (kind: "preview"|"apply"|"inspect", value: string) => { try { await navigator.clipboard.writeText(value); setCopied(kind); } catch { setCopied(null); } };
  const toggle = (id: string) => { setSelected(old => old.includes(id) ? old.filter(x => x !== id) : [...old,id]); setCopied(null); };
  return <section className="space-y-5" aria-label={zh ? "Agent 记忆范围" : "Agent memory scope"}>
    <div className="rounded-xl border border-line bg-panel p-5">
      <h2 className="text-lg font-semibold">{zh ? "Agent 记忆互通" : "Agent memory sharing"}</h2>
      <p className="mt-2 text-sm text-muted">{zh ? "默认各自独立。只有主动选择同一个共享组，指定 Agent 才会读写同一份记忆。" : "Separate by default. Opt selected Agents into the same group to read and write a common memory database."}</p>
      <fieldset className="mt-4 grid gap-3 sm:grid-cols-2">
        <legend className="sr-only">{zh ? "记忆模式" : "Memory mode"}</legend>
        {[false,true].map(value => <label key={String(value)} className="flex cursor-pointer gap-3 rounded-lg border border-line p-4">
          <input type="radio" name="memory-scope" checked={shared === value} onChange={() => {setShared(value);setCopied(null);}}/>
          {value ? <Users size={20}/> : <Lock size={20}/>}
          <span><strong>{value ? (zh ? "共享组（主动开启）" : "Shared group (opt-in)") : (zh ? "独立记忆（默认）" : "Private memory (default)")}</strong><br/><span className="text-sm text-muted">{value ? (zh ? "组内双向共用" : "Members share both ways") : (zh ? "互不读取" : "Separate databases")}</span></span>
        </label>)}
      </fieldset>
      {shared && <label className="mt-4 block text-sm">{zh ? "共享组名称" : "Shared group name"}
        <input value={group} onChange={e => {setGroup(e.target.value);setCopied(null);}} maxLength={63} className="mt-1 block w-full rounded border border-line bg-panel p-2" aria-invalid={!valid}/>
        {!valid && <span role="alert">{zh ? "请输入组名：小写字母、数字、下划线、连字符，不能使用系统保留名。" : "Enter a group name: lowercase letters, digits, underscores and hyphens; no reserved device names."}</span>}
      </label>}
      <fieldset className="mt-4 grid gap-2 sm:grid-cols-3">
        <legend className="mb-2 text-sm font-semibold">{zh ? "配置哪些 Agent" : "Choose Agents to configure"}</legend>
        {targets.map(([id,label]) => <label key={id} className="flex items-center gap-2 rounded border border-line p-2"><input type="checkbox" aria-label={label} checked={selected.includes(id)} onChange={() => toggle(id)}/><span>{label}{manual.has(id) && <small className="ml-1 text-muted">({zh ? "手动导入" : "manual"})</small>}</span></label>)}
      </fieldset>
      <p className="mt-3 text-sm text-muted">{zh ? "这里只选择本次配置目标，并未读取真实安装状态；未勾选的 Agent 保持原配置。退出共享组请选「独立记忆」并重新配置该 Agent。旧版本的注册不会自动隔离。" : "These are configuration targets, not detected members. Unchecked Agents retain their existing configurations. To leave a group, select Private memory and reconfigure that Agent. Older registrations are not automatically isolated."}</p>
      {shared && <p className="mt-3 text-sm">{zh ? "加入组是切换当前记忆库，并非同时读取独立库和共享库。同名组可能已存在并含有其他成员或旧记忆。同组成员能读写、修正和删除共享记忆。退出组不会删除旧库，已读取的内容也无法撤回。" : "Joining switches the active database; it does not read private and shared stores together. A group with this name may already exist, including members and previous memories. Members can read, write, correct and delete group memories. Leaving does not delete the old database or retract already-read content."}</p>}
    </div>
    <div className="rounded-xl border border-line bg-panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{zh ? "配置预览（未应用）" : "Configuration preview (not applied)"}</h3>
        <button type="button" disabled={!commands} onClick={() => void copy("preview", commands)} className="flex items-center gap-2 rounded border border-line px-3 py-2 disabled:opacity-40">{copied === "preview" ? <Check size={16}/> : <Copy size={16}/>} {copied === "preview" ? (zh ? "已复制" : "Copied") : (zh ? "复制预览" : "Copy preview")}</button>
      </div>
      <p className="my-3 text-sm text-muted">{zh ? "在本机终端先执行预览，再执行确认的配置命令；配置保存后，必须完全退出并重启受影响的 Agent 才生效。标为手动导入的客户端需自行合并输出配置。Continue 在目标工作区中运行。本页面不改配置或切换当前数据库。" : "Run previews in your terminal, then apply the confirmed commands and restart affected Agents. Clients marked manual require importing the output. Run Continue commands in the intended workspace. This panel never changes configurations or the current database."}</p>
      <textarea aria-label={zh ? "配置命令" : "Configuration commands"} readOnly value={commands} rows={Math.min(12, Math.max(3, commands.split("\n").length))} className="w-full resize-y rounded border border-line bg-panel p-3 font-mono text-xs"/>
      <div className="mt-4 mb-2 flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold">{zh ? "确认预览后，手动执行配置" : "Apply manually after reviewing preview"}</h4>
        <button type="button" disabled={!apply} onClick={() => void copy("apply",apply)} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-40">{copied === "apply" ? (zh ? "已复制" : "Copied") : (zh ? "复制执行命令" : "Copy apply commands")}</button></div>
      <textarea aria-label={zh ? "执行配置命令" : "Apply commands"} readOnly value={apply} rows={Math.min(10, Math.max(2, apply.split("\n").length))} className="w-full resize-y rounded border border-line bg-panel p-3 font-mono text-xs"/>
      <div className="mt-4 mb-2 flex flex-wrap items-center justify-between gap-2"><h4 className="font-semibold">{zh ? "打开所选记忆库" : "Open selected memory database"}</h4>
        <button type="button" disabled={!inspect} onClick={() => void copy("inspect",inspect)} className="rounded border border-line px-3 py-2 text-sm disabled:opacity-40">{copied === "inspect" ? (zh ? "已复制" : "Copied") : (zh ? "复制查看命令" : "Copy Inspector commands")}</button></div>
      <p className="mb-2 text-sm text-muted">{zh ? "一次运行一条查看命令；同时打开多个库需使用不同的 --port。" : "Run one Inspector command at a time, or select a different --port for each simultaneous instance."}</p>
      <textarea aria-label={zh ? "查看记忆库命令" : "Inspector commands"} readOnly value={inspect} rows={Math.min(6, Math.max(2, inspect.split("\n").length))} className="w-full rounded border border-line bg-panel p-3 font-mono text-xs"/>
      <p className="mt-3 text-sm text-muted">{zh ? "切换不会自动复制或融合历史数据；可通过现有导出、导入预览流程手动审查。文件隔离不是同一操作系统账号下的恶意进程沙箱。" : "Switching never copies or merges past data; review existing export/import previews manually. File isolation is not a sandbox against malicious processes under the same OS account."}</p>
    </div>
  </section>;
}
