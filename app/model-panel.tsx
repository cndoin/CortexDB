"use client";

import { useCallback, useEffect, useState } from "react";
import type { Locale } from "./i18n";

interface ModelStatus {
  model: string;
  dimensions: number;
  dtype: string;
  available: boolean;
  active: boolean;
  busy: boolean;
  cached: Record<string, number>;
}

export default function ModelPanel({ locale }: { locale: Locale }) {
  const zh = locale === "zh";
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/api/models", { cache: "no-store", signal });
      if (!response.ok) throw new Error(zh ? "无法读取模型状态。" : "Could not read model status.");
      setStatus(await response.json());
      setError(null);
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [zh]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function change(action: "enable" | "disable") {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setStatus(result as ModelStatus);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  const button = "rounded border border-line px-3 py-2 text-sm disabled:opacity-50";
  return (
    <section data-testid="model-panel" className="rounded-lg border border-line bg-panel p-5 space-y-3">
      <h2 className="font-semibold">{zh ? "本地向量模型" : "Local embedding model"}</h2>
      <p className="text-sm text-muted">{zh
        ? "启用后，本次 Inspector 进程使用本地模型执行检索。首次启用会生成缓存，服务器重启后需重新启用。"
        : "Enabling uses the local model for Inspector retrieval in this server process. The first run builds the cache. Enable again after restarting the server."}</p>
      {status && <>
        <p className="font-mono text-sm">{status.model} · {status.dtype} · {status.dimensions}{zh ? " 维" : " dimensions"}</p>
        <p role="status" data-testid="model-status" className="text-sm">{busy || status.busy
          ? (zh ? "正在切换模型…" : "Changing model…")
          : status.active ? (zh ? "已启用神经模型" : "Neural model enabled")
          : status.available ? (zh ? "已安装，未启用" : "Installed, disabled") : (zh ? "找不到本地模型文件" : "Local model files unavailable")}</p>
        <dl className="text-sm text-muted">
          <dt>{zh ? "SQLite 中的向量缓存" : "Cached vectors in SQLite"}</dt>
          {Object.entries(status.cached).map(([name, count]) => <dd key={name} className="break-words font-mono">{name} · {count}</dd>)}
          {Object.keys(status.cached).length === 0 && <dd>0</dd>}
        </dl>
        <div className="flex gap-2">
          <button className={button} disabled={busy || status.busy || (!status.available && !status.active)}
            onClick={() => void change(status.active ? "disable" : "enable")}>
            {status.active ? (zh ? "停用神经模型" : "Disable neural model") : (zh ? "启用神经模型" : "Enable neural model")}
          </button>
          <button className={button} disabled={busy} onClick={() => void refresh()}>{zh ? "刷新状态" : "Refresh status"}</button>
        </div>
      </>}
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    </section>
  );
}
