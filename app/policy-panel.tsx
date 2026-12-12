"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { ManagedPolicy } from "@/src/engine/managed-policy";
import type { Locale } from "./i18n";

type PolicyRow = ({ invalid: false } & ManagedPolicy | { invalid: true }) & {
  id: string;
  version: number;
  enabled: boolean;
};

interface PolicyLibrary {
  managed: PolicyRow[];
  builtins: { id: string; text: string; severity: string }[];
}

const empty: ManagedPolicy = { effect: "block", match: "forbid", phrase: "", description: "" };
type ScopeField = "projects" | "environments" | "actions" | "principals";
const emptyScope: Record<ScopeField, string> = { projects: "", environments: "", actions: "", principals: "" };
const splitScope = (value: string) => value.split(",").map((entry) => entry.trim()).filter(Boolean);
const control = "rounded border border-line bg-panel px-3 py-2 text-sm text-text";
const button = control + " disabled:opacity-50";

export default function PolicyPanel({ locale, onChanged }: { locale: Locale; onChanged: () => void }) {
  const zh = locale === "zh";
  const effects = { block: zh ? "阻止" : "Block", confirm: zh ? "要求确认" : "Require confirmation", warn: zh ? "警告" : "Warn" };
  const matches = { forbid: zh ? "禁止出现" : "Forbid phrase", require: zh ? "必须包含" : "Require phrase" };
  const [library, setLibrary] = useState<PolicyLibrary | null>(null);
  const [editing, setEditing] = useState<PolicyRow | null>(null);
  const [draft, setDraft] = useState<ManagedPolicy>(empty);
  const [scope, setScope] = useState(emptyScope);
  const [retiring, setRetiring] = useState<PolicyRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/policies", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(zh ? "无法加载策略。" : "Could not load policies.");
        setLibrary(await response.json());
      })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [zh]);

  async function update(action: "save" | "disable", row: PolicyRow | null) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/policies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...draft, action, id: row?.id, version: row?.version,
          scope: { projects: splitScope(scope.projects), environments: splitScope(scope.environments), actions: splitScope(scope.actions) },
          appliesTo: splitScope(scope.principals),
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setLibrary(result as PolicyLibrary);
      setRetiring(null);
      setEditing(null);
      setDraft(empty);
      setScope(emptyScope);
      onChanged();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update("save", editing);
  }

  const scopeLabels = {
    projects: zh ? "项目" : "Projects",
    environments: zh ? "环境" : "Environments",
    actions: zh ? "动作关键词" : "Action words",
    principals: zh ? "操作者" : "Principals",
  };

  function edit(row: PolicyRow & ManagedPolicy) {
    setEditing(row);
    setDraft(row);
    setScope({
      projects: row.scope?.projects?.join(", ") ?? "",
      environments: row.scope?.environments?.join(", ") ?? "",
      actions: row.scope?.actions?.join(", ") ?? "",
      principals: row.appliesTo?.join(", ") ?? "",
    });
    setRetiring(null);
  }

  return (
    <section data-testid="policy-panel" className="grid gap-5 lg:grid-cols-2">
      <form onSubmit={save} className="rounded-lg border border-line bg-panel p-5 space-y-3">
        <h2 className="font-semibold">{editing ? (zh ? "编辑策略" : "Edit policy") : (zh ? "新建策略" : "New policy")}</h2>
        <p className="text-sm text-muted">{zh
          ? "按不区分大小写的原文短语匹配。保存后，记忆验证会检查这条规则。"
          : "Matches literal phrases without regard to case. Saved policies are checked during memory verification."}</p>
        <fieldset disabled={busy || library === null} className="grid gap-3">
          <label className="grid gap-1 text-sm">{zh ? "命中时处理" : "Effect"}
            <select className={control} value={draft.effect} onChange={(event) => setDraft({ ...draft, effect: event.target.value as ManagedPolicy["effect"] })}>
              {Object.entries(effects).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">{zh ? "匹配方式" : "Match"}
            <select className={control} value={draft.match} onChange={(event) => setDraft({ ...draft, match: event.target.value as ManagedPolicy["match"] })}>
              {Object.entries(matches).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-sm">{zh ? "短语" : "Phrase"}
            <input className={control} maxLength={250} required value={draft.phrase} onChange={(event) => setDraft({ ...draft, phrase: event.target.value })} />
          </label>
          <label className="grid gap-1 text-sm">{zh ? "说明" : "Description"}
            <input className={control} maxLength={1000} required value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
          </label>
          <details className="grid gap-2">
            <summary className="cursor-pointer text-sm">{zh ? "适用范围" : "Scope"}</summary>
            <p className="my-2 text-sm text-muted">{zh ? "多个值用逗号分隔，留空表示不限。" : "Separate entries with commas. Blank fields apply to all."}</p>
            {(Object.keys(scopeLabels) as ScopeField[]).map((field) => <label key={field} className="grid gap-1 text-sm">
              {scopeLabels[field]}
              <input className={control} maxLength={1700} value={scope[field]}
                onChange={(event) => setScope({ ...scope, [field]: event.target.value })} />
            </label>)}
          </details>
          <div className="flex gap-2">
            <button className={button} type="submit">{zh ? "保存策略" : "Save policy"}</button>
            {editing && <button className={button} type="button" onClick={() => { setEditing(null); setDraft(empty); setScope(emptyScope); }}>
              {zh ? "取消编辑" : "Cancel edit"}
            </button>}
          </div>
        </fieldset>
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      </form>
      <div className="rounded-lg border border-line bg-panel p-5 space-y-3 min-w-0">
        <h2 className="font-semibold">{zh ? "自定义策略" : "Custom policies"}</h2>
        {library?.managed.length === 0 && <p className="text-sm text-muted">{zh ? "暂无自定义策略。" : "No custom policies yet."}</p>}
        <ul className="divide-y divide-line">
          {library?.managed.map((row) => <li key={row.id} className="space-y-2 py-3" data-testid="policy-row">
            {row.invalid ? <p className="break-words font-medium">
              {zh ? "策略格式无效，请核查后停用并重新创建" : "Invalid policy. Review, disable and recreate it."} · {row.id}
            </p> : <>
            <p className="break-words font-medium">{row.description}</p>
            <p className="break-words text-sm text-muted">{effects[row.effect]} · {matches[row.match]} · {row.phrase}</p>
            {row.scope || row.appliesTo ? <dl className="text-sm text-muted">
              {(Object.keys(scopeLabels) as ScopeField[]).map((field) => {
                const values = field === "principals" ? row.appliesTo : row.scope?.[field];
                return values?.length ? <div key={field} className="flex flex-wrap gap-x-2">
                  <dt>{scopeLabels[field]}</dt><dd className="break-words">{values.join(", ")}</dd>
                </div> : null;
              })}
            </dl> : null}
            </>}
            {retiring?.id === row.id ? <div className="flex flex-wrap items-center gap-2">
              <button className={button} disabled={busy} onClick={() => void update("disable", row)}>{zh ? "确认停用" : "Confirm disable"}</button>
              <button className={button} disabled={busy} onClick={() => setRetiring(null)}>{zh ? "取消" : "Cancel"}</button>
            </div> : row.enabled ? <div className="flex gap-2">
              {!row.invalid && <button className={button} disabled={busy} onClick={() => edit(row)}>{zh ? "编辑" : "Edit"}</button>}
              <button className={button} disabled={busy} onClick={() => setRetiring(row)}>{zh ? "停用" : "Disable"}</button>
            </div> : <p className="text-sm text-muted">{zh ? "未生效" : "Inactive"}</p>}
          </li>)}
        </ul>
        <details>
          <summary className="cursor-pointer text-sm">{zh ? "内置策略（只读）" : "Built-in rules (read-only)"} {library && `(${library.builtins.length})`}</summary>
          <ul className="space-y-2 py-2 text-sm text-muted">
            {library?.builtins.map((rule) => <li key={rule.id}>{rule.text}</li>)}
          </ul>
        </details>
      </div>
    </section>
  );
}
