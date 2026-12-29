"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "./i18n";
import { useInspectorAccess } from "./inspector-access";

interface ModelChoice {
  model: string;
  dimensions: number;
  dtype: string;
  device: string;
  available: boolean;
  key: string;
}

interface ModelStatus {
  models: ModelChoice[];
  activeModel: string | null;
  busy: boolean;
  runtimeSupported?: boolean;
  cached: Record<string, number>;
}

function validStatus(value: unknown): value is ModelStatus {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<ModelStatus>;
  return Array.isArray(data.models) && data.models.every(choice => choice &&
    [choice.model, choice.dtype, choice.device, choice.key].every(field => typeof field === "string" && !!field.trim()) &&
    Number.isSafeInteger(choice.dimensions) && choice.dimensions > 0 && typeof choice.available === "boolean") &&
    new Set(data.models.map(choice => choice.key)).size === data.models.length &&
    (data.activeModel === null || typeof data.activeModel === "string") && typeof data.busy === "boolean" &&
    (data.runtimeSupported === undefined || typeof data.runtimeSupported === "boolean") &&
    !!data.cached && typeof data.cached === "object" && !Array.isArray(data.cached) &&
    Object.values(data.cached).every(n => Number.isSafeInteger(n) && n >= 0);
}

export default function ModelPanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const { canWrite, notice } = useInspectorAccess(zh);
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [selection, setSelection] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal, background = false) => {
    const attempt = ++sequence.current;
    setLoading(true);
    if (!background) setStatus(null);
    setError(null);
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetch("/api/models", { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) throw new Error();
      const data: unknown = await response.json();
      if (!validStatus(data)) throw new Error();
      if (!signal?.aborted && sequence.current === attempt) setStatus(data);
    } catch {
      if (!signal?.aborted && sequence.current === attempt) {
        setStatus(null);
        setError("read");
      }
    } finally {
      if (!signal?.aborted && sequence.current === attempt) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => { controller.abort(); sequence.current++; };
  }, [refresh]);

  useEffect(() => {
    if (!status?.busy || busy || loading) return;
    // Another Inspector tab may already be warming the model. Poll only the
    // read endpoint and stop when the service reports a final state.
    const timer = setTimeout(() => void refresh(undefined, true), 3000);
    return () => clearTimeout(timer);
  }, [status, busy, loading, refresh]);

  const selected = status?.models.find(({ key }) => key === selection)
    ?? status?.models.find(({ key }) => key === status.activeModel)
    ?? status?.models.find(choice => choice.available)
    ?? status?.models[0];

  const unsupported = status?.runtimeSupported === false;

  async function change(action: "enable" | "disable") {
    if (!canWrite || busy || loading || !status || status.busy || (action === "enable" && (unsupported || !selected?.available))) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/models", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, model: selected?.model, dtype: selected?.dtype }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "Model change failed.");
      if (!validStatus(result) || result.activeModel !== (action === "enable" ? selected?.key : null)) throw new Error("Invalid model status response.");
      setStatus(result);
    } catch (failure) {
      setStatus(null);
      const message = failure instanceof Error ? failure.message : String(failure);
      setError(message || "Model change failed.");
    } finally {
      setBusy(false);
    }
  }

  const button = "min-h-11 rounded border border-line px-3 py-2 text-sm disabled:opacity-50";
  return (
    <section data-testid="model-panel" className="rounded-lg border border-line bg-panel p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">{zh ? "本地向量模型" : "Local embedding model"}</h2>
        <button type="button" className={button} disabled={busy || loading} onClick={() => void refresh()}>{zh ? "刷新状态" : "Refresh status"}</button>
      </div>
      <p className="text-sm text-muted">{zh
        ? "启用后，本次 Inspector 进程使用本地模型执行检索。首次启用会生成缓存，服务器重启后需重新启用。"
        : "Enabling uses the local model for Inspector retrieval in this server process. The first run builds the cache. Enable again after restarting the server."}</p>
      {notice}
      {loading && !status && <p role="status" className="text-sm text-muted">{zh ? "正在读取模型状态…" : "Loading model status…"}</p>}
      {unsupported && <p data-testid="model-runtime-unavailable" className="rounded border border-line bg-ink p-3 text-sm">
        {zh ? "当前内置 ONNX Runtime 不支持 Intel Mac（macOS x64），即使模型文件已安装也无法启用神经向量检索。词法检索和图检索仍然可用，无需重新下载模型。" : "The bundled ONNX Runtime does not support Intel Macs (macOS x64). Neural vector retrieval cannot be enabled even with installed model files. Lexical and graph retrieval remain available; there is no need to re-download the model."}
      </p>}
      {status && !selected && <p className="text-sm text-muted">{zh ? "没有可选的本地模型。" : "No local model choices reported."}</p>}
      {status && selected && <>
        <label className="grid min-w-0 gap-1 text-sm">
          {zh ? "选择本地模型" : "Select local model"}
          <select className="min-h-11 min-w-0 w-full rounded border border-line bg-panel px-3 py-2" value={selected.key}
            disabled={busy || status.busy} onChange={(event) => setSelection(event.target.value)}>
            {status.models.map(({ model, dtype, available, key }) => <option key={key} value={key}>
              {model} · {dtype}{available ? "" : (zh ? "（未安装）" : " (not installed)")}
            </option>)}
          </select>
        </label>
        <div className="ix-model-details space-y-1 rounded border border-line bg-ink p-3 text-sm" data-active={selected.key === status.activeModel}>
          <p className="text-xs font-semibold text-muted">{selected.key === status.activeModel ? (zh ? "所选模型（运行中）" : "Selected model (active)") : (zh ? "所选模型（尚未启用）" : "Selected model (not active)")}</p>
          <p className="break-all font-medium text-text">{selected.model} · {selected.dtype}</p>
          <p className="break-words text-muted">{selected.device.toUpperCase()} · {selected.dimensions}{zh ? " 维" : " dimensions"} · {selected.available ? (zh ? "已安装" : "Installed") : (zh ? "未安装" : "Not installed")}</p>
        </div>
        {status.activeModel && <p className="break-all text-sm">{zh ? "运行中" : "Active"} · {status.activeModel}</p>}
        <p role="status" data-testid="model-status" className="text-sm">{busy || status.busy
          ? (zh ? "正在切换模型…" : "Changing model…")
          : unsupported ? (zh ? "当前运行时不支持神经向量检索" : "Neural retrieval unsupported by this runtime")
          : status.activeModel ? (zh ? "已启用神经模型" : "Neural model enabled")
          : selected.available ? (zh ? "已安装，未启用" : "Installed, disabled") : (zh ? "找不到本地模型文件" : "Local model files unavailable")}</p>
        <dl className="ix-model-cache text-sm text-muted">
          <dt>{zh ? "SQLite 中的向量缓存" : "Cached vectors in SQLite"}</dt>
          {Object.entries(status.cached).map(([name, count]) => <dd key={name} className="break-all font-mono">{name} · {count.toLocaleString(locale)}</dd>)}
          {Object.keys(status.cached).length === 0 && <dd>0</dd>}
        </dl>
        <div className="flex flex-wrap gap-2">
          {selected.key !== status.activeModel && <button className={button + " ix-action"}
            disabled={!canWrite || busy || status.busy || !selected.available || unsupported} onClick={() => void change("enable")}>
            {status.activeModel ? (zh ? "切换模型" : "Switch model") : (zh ? "启用神经模型" : "Enable neural model")}
          </button>}
          {status.activeModel && <button className={button} disabled={!canWrite || busy || status.busy} onClick={() => void change("disable")}>
            {zh ? "停用神经模型" : "Disable neural model"}
          </button>}
        </div>
      </>}
      {error && <p role="alert" className="text-sm text-red-500">{error === "read"
        ? (zh ? "无法读取模型状态，请刷新重试。" : "Could not read model status. Refresh to retry.")
        : error + (zh ? " 当前模型状态未知，请刷新确认后再操作。" : " Current model state is unknown. Refresh before retrying.")}</p>}
    </section>
  );
}
