"use client";

import { useEffect, useState } from "react";
import type { Locale } from "./i18n";

import { candidateDecision, candidatePage, type ReviewEntry as Entry, type ReviewState as State } from "./lib/candidate-review-result";
const button = "rounded border border-line px-3 py-1 text-sm disabled:opacity-40";

export default function CandidateReviewPanel({ locale, onChanged }: { locale: Locale; onChanged: () => void }) {
  const zh = locale === "zh";
  const [state, setState] = useState<State>("pending");
  const [cursors, setCursors] = useState([""]);
  const [page, setPage] = useState<{ entries: Entry[]; next: string | null }>();
  const [generation, reload] = useState(0);
  const [reference, setReference] = useState("");
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const after = cursors.at(-1)!;

  useEffect(() => {
    const abort = new AbortController();
    setPage(undefined);
    setNotice("");
    setSelected("");
    setReference("");
    const params = new URLSearchParams({ state, after });
    void fetch("/api/candidate-review?" + params, { signal: abort.signal }).then(async (response) => {
      if (!response.ok) throw new Error();
      const data = candidatePage(await response.json(), state, after);
      if (!data) throw new Error("Invalid review page");
      if (!abort.signal.aborted) setPage(data);
    }).catch(() => {
      if (!abort.signal.aborted) setNotice(zh ? "候选队列暂时不可用。" : "The review queue is unavailable.");
    });
    return () => abort.abort();
  }, [state, after, generation, zh]);

  function navigate(next: string[]) {
    setPage(undefined);
    setNotice("");
    setSelected("");
    setReference("");
    setCursors(next);
  }

  async function review(id: string, decision: "approve" | "reject") {
    setBusy(true);
    setNotice("");
    try {
      const response = await fetch("/api/candidate-review", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, decision, reference: decision === "approve" ? reference : undefined }),
      });
      const payload = await response.json();
      const result = response.ok ? candidateDecision(payload, id, decision) : null;
      if (!result) throw new Error("Invalid review receipt");
      if (result.status === "pending") {
        setNotice(zh && result.reasonCode === "newer_authoritative_conflict"
          ? "存在更新的用户确认记忆与该候选冲突，请补充最新人工确认引用，或拒绝候选。"
          : result.reason);
        return;
      }
      navigate([""]);
      reload((value) => value + 1);
      onChanged();
    } catch {
      // The server may have committed a decision before its acknowledgement
      // was lost or malformed. Hide the old queue until an explicit read
      // resolves the outcome; never automatically retry the mutation.
      setPage(undefined);
      setSelected("");
      setReference("");
      setNotice(zh ? "审批结果未知，请刷新队列确认后再操作。" : "Review outcome unknown. Refresh the queue before trying again.");
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return <section className="space-y-3 rounded-lg border border-line bg-panel p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">{zh ? "候选记忆审批" : "Candidate review"}</h2>
      <label className="text-sm">
        {zh ? "状态" : "Status"}{" "}
        <select value={state} disabled={busy} className="rounded border border-line bg-ink p-1" onChange={(event) => {
          navigate([""]);
          setState(event.target.value as State);
        }}>
          <option value="pending">{zh ? "待审批" : "Pending"}</option>
          <option value="approved">{zh ? "已通过" : "Approved"}</option>
          <option value="rejected">{zh ? "已拒绝" : "Rejected"}</option>
        </select>
      </label>
    </div>
    {notice && <p role="alert" className="text-sm text-muted">{notice}</p>}
    {!page && !notice && <p role="status" className="text-sm text-muted">{zh ? "正在读取候选队列…" : "Loading review queue…"}</p>}
    {page?.entries.length === 0 && <p className="text-sm text-muted">{zh ? "当前没有候选。" : "No candidates in this state."}</p>}
    <ul className="space-y-2">
      {page?.entries.map((entry) => <li key={entry.id} className="space-y-2 rounded border border-line p-3 text-sm">
        <p className="whitespace-pre-wrap break-words">{entry.content ?? entry.node_id ?? entry.id}</p>
        <p className="text-xs text-muted">{entry.provenance} · {new Date(entry.created_at).toLocaleString(locale)}</p>
        {entry.task && <p className="break-all text-xs text-muted">
          {zh ? "任务" : "Task"} · {entry.task.id} · {zh ? ({
            plan: "计划", outcome: "结果", failure: "失败", cause: "原因", fix: "修复", verification: "验证",
          } as Record<string, string>)[entry.task.stage] : entry.task.stage}
          {entry.task.runtime && " · " + JSON.stringify(entry.task.runtime)}
        </p>}
        {entry.evidence?.length ? <ul className="list-inside list-disc break-all text-xs text-muted">
          {entry.evidence.map((item, index) => <li key={index}>{item.kind} · {item.ref}</li>)}
        </ul> : null}
        {state === "pending" && (selected === entry.id ? <div className="flex flex-wrap gap-2">
          <input value={reference} onChange={(event) => setReference(event.target.value)} maxLength={1024}
            aria-label={zh ? "补充人工证据引用" : "Optional human evidence reference"}
            placeholder={zh ? "可填写人工证据引用" : "Optional human evidence reference"}
            className="min-w-0 flex-1 rounded border border-line bg-ink px-2 py-1" />
          <button className={button} disabled={busy} onClick={() => void review(entry.id, "approve")}>{zh ? "批准并写入" : "Approve and save"}</button>
          <button className={button} disabled={busy} onClick={() => void review(entry.id, "reject")}>{zh ? "拒绝并清除文本" : "Reject and clear text"}</button>
        </div> : <button className={button} disabled={busy} onClick={() => { setSelected(entry.id); setReference(""); }}>
          {zh ? "审批" : "Review"}
        </button>)}
      </li>)}
    </ul>
    <div className="flex gap-2">
      <button className={button} disabled={busy || cursors.length < 2} onClick={() => navigate(cursors.slice(0, -1))}>{zh ? "上一页" : "Previous"}</button>
      <button className={button} disabled={busy || !page?.next} onClick={() => page?.next && navigate([...cursors, page.next])}>{zh ? "下一页" : "Next"}</button>
      <button className={button} disabled={busy} onClick={() => { navigate([""]); reload((value) => value + 1); }}>{zh ? "刷新" : "Refresh"}</button>
    </div>
  </section>;
}
