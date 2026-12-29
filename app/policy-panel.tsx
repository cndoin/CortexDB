"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { managedScope, type ManagedPolicy } from "@/src/engine/managed-policy";
import type { Locale } from "./i18n";
import { useInspectorAccess } from "./inspector-access";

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
const splitScope = (value: string) => value.split(/[,，]/).map((entry) => entry.trim()).filter(Boolean);
const control = "rounded border border-line bg-panel px-3 py-2 text-sm text-text";
const button = control + " disabled:opacity-50";

function validLibrary(value: unknown): value is PolicyLibrary {
  if (!value || typeof value !== "object") return false;
  const { managed, builtins } = value as PolicyLibrary;
  if (!Array.isArray(managed) || !Array.isArray(builtins) ||
    !builtins.every(row => row && typeof row.id === "string" && typeof row.text === "string")) return false;
  const ids = new Set<string>();
  return managed.every(row => {
    if (!row || typeof row.id !== "string" || !row.id || ids.has(row.id) || typeof row.invalid !== "boolean" ||
      !Number.isSafeInteger(row.version) || row.version < 0 || typeof row.enabled !== "boolean") return false;
    ids.add(row.id);
    if (row.invalid) return true;
    try { managedScope(row.scope, row.appliesTo); } catch { return false; }
    return ["block", "confirm", "warn"].includes(row.effect) && ["forbid", "require"].includes(row.match) &&
      typeof row.description === "string" && typeof row.phrase === "string";
  });
}

export default function PolicyPanel({ locale, onChanged }: { locale: Locale; onChanged: () => void }) {
  const zh = locale === "zh";
  const { canWrite, notice } = useInspectorAccess(zh);
  const effects = { block: zh ? "阻止" : "Block", confirm: zh ? "要求确认" : "Require confirmation", warn: zh ? "警告" : "Warn" };
  const matches = { forbid: zh ? "禁止出现" : "Forbid phrase", require: zh ? "必须包含" : "Require phrase" };
  const [library, setLibrary] = useState<PolicyLibrary | null>(null);
  const [editing, setEditing] = useState<PolicyRow | null>(null);
  const [draft, setDraft] = useState<ManagedPolicy>(empty);
  const [scope, setScope] = useState(emptyScope);
  const [retiring, setRetiring] = useState<PolicyRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [generation, reload] = useState(0);
  const [saved, setSaved] = useState<"save" | "disable" | null>(null);
  const phrase = useRef<HTMLInputElement>(null);
  const stale = !!editing && !!library && !library.managed.some(row =>
    row.id === editing.id && row.version === editing.version && row.enabled && !row.invalid);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setRetiring(null);
    setError(null);
    setSaved(null);
    fetch("/api/policies", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data: unknown = await response.json();
        if (!validLibrary(data)) throw new Error();
        if (!controller.signal.aborted) setLibrary(data);
      })
      .catch(() => { if (!controller.signal.aborted) setLibrary(null); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [generation]);

  async function update(action: "save" | "disable", row: PolicyRow | null) {
    if (!canWrite || busy || loading || !library || (action === "save" && stale)) return;
    const target = { action, id: row?.id, version: row?.version };
    setSaved(null);
    let qualifiers: Pick<ManagedPolicy, "scope" | "appliesTo"> = {};
    if (action === "save") {
      if (!draft.phrase.trim() || !draft.description.trim()) {
        setError(zh ? "请填写有效的短语和说明。" : "Enter a phrase and description.");
        return;
      }
      try {
        qualifiers = managedScope({ projects: splitScope(scope.projects), environments: splitScope(scope.environments),
          actions: splitScope(scope.actions) }, splitScope(scope.principals));
      } catch {
        setError(zh ? "每项最多填 20 个值。名称使用英文字母、数字、下划线、点、冒号或连字符，动作只用英文字母或数字。"
          : "Use up to 20 entries per field. Names accept letters, numbers, _, ., : or -. Action words accept only letters and numbers.");
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/policies", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "disable" ? target : { ...target, effect: draft.effect, match: draft.match,
          phrase: draft.phrase.trim(), description: draft.description.trim(), ...qualifiers }),
      });
      const result = await response.json();
      if (!response.ok && [400, 404, 409, 415].includes(response.status) && typeof result?.error === "string") {
        if (response.status === 404 || response.status === 409) { setLibrary(null); setRetiring(null); }
        setError(result.error);
        return;
      }
      if (!response.ok || !validLibrary(result)) throw new Error();
      const previous = new Set(library.managed.map(rule => rule.id));
      const updated = result.managed.find(rule => row ? rule.id === row.id : !previous.has(rule.id));
      if (!updated || (action === "disable" ? updated.enabled : updated.invalid || !updated.enabled || updated.version === row?.version)) throw new Error();
      setLibrary(result);
      setRetiring(null);
      // Disabling a different row must leave the user's current draft intact.
      if (action === "save" || editing?.id === row?.id) cancelEdit();
      setSaved(action);
      onChanged();
    } catch {
      setLibrary(null);
      setRetiring(null);
      setError(zh ? "保存结果未知。请刷新策略并核实后再操作。" : "Policy outcome unknown. Refresh policies and verify the change before retrying.");
      onChanged();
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

  function cancelEdit() {
    setEditing(null);
    setDraft(empty);
    setScope(emptyScope);
    setError(null);
    setSaved(null);
  }

  function edit(row: PolicyRow & ManagedPolicy) {
    setSaved(null);
    setError(null);
    setEditing(row);
    setDraft(row);
    setScope({
      projects: row.scope?.projects?.join(", ") ?? "",
      environments: row.scope?.environments?.join(", ") ?? "",
      actions: row.scope?.actions?.join(", ") ?? "",
      principals: row.appliesTo?.join(", ") ?? "",
    });
    setRetiring(null);
    phrase.current?.focus();
  }

  return (
    <section data-testid="policy-panel" className="grid gap-5 lg:grid-cols-2">
      <form onSubmit={save} className="rounded-lg border border-line bg-panel p-5 space-y-3">
        <h2 className="font-semibold">{editing ? (zh ? "编辑策略" : "Edit policy") : (zh ? "新建策略" : "New policy")}</h2>
        <p className="text-sm text-muted">{zh
          ? "按不区分大小写的原文短语匹配。保存后，记忆验证会检查这条规则。"
          : "Matches literal phrases without regard to case. Saved policies are checked during memory verification."}</p>
        {notice}
        <fieldset disabled={!canWrite || busy || loading || library === null} className="grid min-w-0 gap-3">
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
            <input ref={phrase} className={control} maxLength={250} required value={draft.phrase} onChange={(event) => setDraft({ ...draft, phrase: event.target.value })} />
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
          {stale && <p role="alert" className="text-sm">{zh ? "这条策略已变更。请保留所需草稿内容，再选择最新策略进行编辑。" : "This policy changed. Copy any draft text you need, then edit the latest version."}</p>}
          <div className="flex flex-wrap gap-2">
            <button className={button + " ix-action"} type="submit" disabled={stale}>{zh ? "保存策略" : "Save policy"}</button>
            {editing && <button className={button} type="button" onClick={cancelEdit}>
              {zh ? "取消编辑" : "Cancel edit"}
            </button>}
          </div>
        </fieldset>
        {busy && <p role="status">{zh ? "正在保存…" : "Saving…"}</p>}
        {saved && <p className="ix-success" role="status">{saved === "disable" ? (zh ? "已停用策略。" : "Policy disabled.") : (zh ? "策略已保存。" : "Policy saved.")}</p>}
        {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      </form>
      <div className="rounded-lg border border-line bg-panel p-5 space-y-3 min-w-0">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 className="font-semibold">{zh ? "自定义策略" : "Custom policies"}</h2>
          <button type="button" className={button} disabled={busy || loading} onClick={() => reload(n => n + 1)}>
            {zh ? "刷新策略" : "Refresh policies"}
          </button>
        </div>
        {loading && <p role="status" className="text-sm text-muted">{zh ? "正在读取策略…" : "Loading policies…"}</p>}
        {!library && !loading && !error && <p role="alert" className="text-sm">{zh ? "读取策略失败，请刷新重试。草稿仍保留在此页。" : "Could not load policies. Refresh to retry. Your draft stays on this page."}</p>}
        {library?.managed.length === 0 && <p className="text-sm text-muted">{zh ? "暂无自定义策略。" : "No custom policies yet."}</p>}
        <ul className="divide-y divide-line" aria-busy={loading || busy}>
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
              <button className={button + " ix-danger"} disabled={!canWrite || busy || loading} onClick={() => void update("disable", row)}>{zh ? "确认停用" : "Confirm disable"}</button>
              <button className={button} disabled={busy} onClick={() => setRetiring(null)}>{zh ? "取消" : "Cancel"}</button>
            </div> : row.enabled ? <div className="flex gap-2">
              {!row.invalid && <button className={button} disabled={!canWrite || busy || loading} onClick={() => edit(row)}>{zh ? "编辑" : "Edit"}</button>}
              <button className={button} disabled={!canWrite || busy || loading} onClick={() => setRetiring(row)}>{zh ? "停用" : "Disable"}</button>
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
