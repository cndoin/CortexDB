"use client";

import { useEffect, useState } from "react";

type Access = "checking" | "writable" | "read-only" | "unknown";

// The mode action reads launch flags only. It never opens a library, loads
// conversations or requests a manager token. Writes still rely on the server.
export function useInspectorAccess(zh: boolean) {
  const [access, setAccess] = useState<Access>("checking");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    async function check() {
      if (controller.signal.aborted) return;
      try {
        const response = await fetch("/api/studio", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "mode" }),
          cache: "no-store", redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (!response.ok) throw new Error();
        const mode = await response.json();
        if (typeof mode?.manager !== "boolean" || typeof mode.sample !== "boolean" ||
          (mode.group !== null && typeof mode.group !== "string") ||
          (mode.readOnly !== undefined && typeof mode.readOnly !== "boolean")) throw new Error();
        if (!controller.signal.aborted) setAccess(mode.readOnly ? "read-only" : "writable");
      } catch {
        if (!controller.signal.aborted) setAccess("unknown");
      }
    }
    queueMicrotask(check);
    return () => controller.abort();
  }, [attempt]);

  const notice = access === "writable" ? null : <div className="ix-access text-sm" role="status">
    {access === "checking" ? (zh ? "正在检查写入权限…" : "Checking write access…")
      : access === "read-only" ? (zh ? "当前记忆库为只读，已停用写入操作。" : "Read-only library. Changes are disabled.")
      : <>{zh ? "尚未确认写入权限，已暂停修改。" : "Write access is unknown. Changes are paused."}
        <button type="button" onClick={() => { setAccess("checking"); retry(n => n + 1); }}>
          {zh ? "重新检查权限" : "Check access again"}
        </button></>}
  </div>;

  return { checking: access === "checking", canWrite: access === "writable", notice };
}
