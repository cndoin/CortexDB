"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "./i18n";
import type { ThemeMode } from "./theme";

interface Memory {
  id: string;
  content: string;
  topic: string;
  archived: boolean;
  invalidated: boolean;
}
interface Page {
  nodes: Memory[];
  next: string | null;
}
interface Neighbourhood {
  center: Memory;
  neighbours: Memory[];
  edges: { id: number; from_id: string; to_id: string; kind: string }[];
  next: number | null;
}

const button = "rounded border border-line px-2 py-1 text-xs text-text disabled:opacity-40";

function RelationMap({ graph, mode }: { graph: Neighbourhood; mode: ThemeMode }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const surface = canvas.current;
    const ctx = surface?.getContext("2d");
    if (!ctx || !surface) return;
    const colors = getComputedStyle(surface);
    const text = colors.getPropertyValue("--text").trim();
    const accent = colors.getPropertyValue("--accent").trim();
    const { width, height } = surface;
    const center = { x: width / 2, y: height / 2 };
    const locations = new Map(graph.neighbours.map((node, index) => {
      const angle = 2 * Math.PI * index / graph.neighbours.length;
      return [node.id, { x: center.x + 280 * Math.cos(angle), y: center.y + 112 * Math.sin(angle) }] as const;
    }));
    locations.set(graph.center.id, center);
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = text;
    ctx.globalAlpha = 0.45;
    for (const edge of graph.edges) {
      const from = locations.get(edge.from_id);
      const to = locations.get(edge.to_id);
      if (!from || !to || from === to) continue;
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const endX = to.x - Math.cos(angle) * 10;
      const endY = to.y - Math.sin(angle) * 10;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(endX, endY);
      ctx.lineTo(endX - 9 * Math.cos(angle - 0.5), endY - 9 * Math.sin(angle - 0.5));
      ctx.moveTo(endX, endY);
      ctx.lineTo(endX - 9 * Math.cos(angle + 0.5), endY - 9 * Math.sin(angle + 0.5));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (const [id, point] of locations) {
      ctx.beginPath();
      ctx.fillStyle = id === graph.center.id ? accent : text;
      ctx.arc(point.x, point.y, id === graph.center.id ? 8 : 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }, [graph, mode]);

  return <canvas ref={canvas} width={720} height={280} aria-hidden="true" className="block h-auto w-full max-w-full rounded bg-ink" />;
}

export default function GraphExplorer({ locale, mode }: { locale: Locale; mode: ThemeMode }) {
  const zh = locale === "zh";
  const [enabled, setEnabled] = useState(false);
  const [cursors, setCursors] = useState([""]);
  const after = cursors.at(-1)!;
  const [page, setPage] = useState<Page | null>(null);
  const [focus, setFocus] = useState("");
  const [lookup, setLookup] = useState("");
  const [edgeCursors, setEdgeCursors] = useState([0]);
  const edgeAfter = edgeCursors.at(-1)!;
  const [graph, setGraph] = useState<Neighbourhood | null>(null);
  const [pageError, setPageError] = useState(false);
  const [graphError, setGraphError] = useState(false);
  const [graphAttempt, setGraphAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setPage(null);
    setPageError(false);
    void fetch("/api/graph?" + new URLSearchParams({ after }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Graph page unavailable");
        const data = await response.json() as Page;
        if (!abort.signal.aborted) setPage(data);
      })
      .catch(() => { if (!abort.signal.aborted) setPageError(true); });
    return () => abort.abort();
  }, [enabled, after]);

  useEffect(() => {
    if (!enabled || !focus) return;
    const abort = new AbortController();
    setGraph(null);
    setGraphError(false);
    void fetch("/api/graph?" + new URLSearchParams({ focus, edge_after: String(edgeAfter) }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Relationships unavailable");
        const data = await response.json() as Neighbourhood;
        if (!abort.signal.aborted) setGraph(data);
      })
      .catch(() => { if (!abort.signal.aborted) setGraphError(true); });
    return () => abort.abort();
  }, [enabled, focus, edgeAfter, graphAttempt]);

  function select(id: string) {
    const target = id.trim();
    if (!target) return;
    if (target === focus && edgeAfter === 0) {
      if (graphError) setGraphAttempt(attempt => attempt + 1);
      return;
    }
    setFocus(target);
    setGraph(null);
    setGraphError(false);
    setEdgeCursors([0]);
  }

  return <section className="mb-4 space-y-3 rounded border border-line bg-panel p-3" data-testid="graph-explorer">
    <button className={button} onClick={() => setEnabled((value) => !value)} aria-expanded={enabled}>
      {zh ? "浏览记忆关系" : "Browse memory relationships"}
    </button>
    {enabled && <>
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); select(lookup); }}>
        <input aria-label={zh ? "记忆 ID" : "Memory ID"} placeholder={zh ? "输入记忆 ID" : "Enter a memory ID"}
          className="min-w-0 flex-1 rounded border border-line bg-ink p-2 text-xs text-text"
          value={lookup} maxLength={4096} onChange={(event) => setLookup(event.target.value)} />
        <button className={button} type="submit">{zh ? "定位" : "Find"}</button>
      </form>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(180px,1fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          {pageError ? <p role="alert">{zh ? "无法加载记忆。" : "Could not load memories."}</p>
            : !page ? <p role="status">{zh ? "加载中…" : "Loading…"}</p>
            : page.nodes.length === 0 ? <p>{zh ? "没有记忆。" : "No memories."}</p>
            : <ul className="max-h-72 space-y-1 overflow-auto">
              {page.nodes.map((node) => <li key={node.id}>
                <button onClick={() => select(node.id)} aria-pressed={node.id === focus}
                  className="block w-full truncate rounded px-2 py-1 text-left text-xs text-text hover:bg-ink">
                  {node.content || node.id}
                </button>
              </li>)}
            </ul>}
          <div className="mt-2 flex gap-2">
            <button className={button} disabled={cursors.length < 2 || (!page && !pageError)} onClick={() => {
              setPage(null); setPageError(false); setCursors(cursors.slice(0, -1));
            }}>{zh ? "上一页" : "Previous"}</button>
            <button className={button} disabled={!page?.next} onClick={() => {
              setCursors([...cursors, page!.next!]); setPage(null); setPageError(false);
            }}>{zh ? "下一页" : "Next"}</button>
          </div>
        </div>
        <div className="min-w-0">
          {graphError ? <p role="alert">{zh ? "无法加载这条记忆的关系。" : "Could not load relationships for this memory."}</p>
            : graph ? <>
              <h3 className="break-words text-sm text-text">{graph.center.content || graph.center.id}</h3>
              <p className="break-all font-mono text-xs text-muted">{graph.center.id}</p>
              {graph.edges.length ? <RelationMap graph={graph} mode={mode} />
                : <p className="my-2 text-xs text-muted">{zh ? "这条记忆没有关系。" : "This memory has no relationships."}</p>}
              <ul className="mt-2 max-h-56 space-y-1 overflow-auto">
                {graph.edges.map((edge) => {
                  const outgoing = edge.from_id === focus;
                  const id = outgoing ? edge.to_id : edge.from_id;
                  const node = graph.neighbours.find((item) => item.id === id) ?? graph.center;
                  return <li key={edge.id} className="flex gap-2 text-xs">
                    <span className="shrink-0 font-mono text-muted">{outgoing ? "→" : "←"} {edge.kind}</span>
                    <button className="min-w-0 flex-1 truncate text-left text-accent hover:underline" onClick={() => select(id)}>
                      {node.content || id}
                    </button>
                    {node.archived && <span className="shrink-0 text-muted">{zh ? "已归档" : "Archived"}</span>}
                    {node.invalidated && <span className="shrink-0 text-muted">{zh ? "已失效" : "Invalidated"}</span>}
                  </li>;
                })}
              </ul>
            </> : <p role="status" className="text-xs text-muted">
              {focus ? (zh ? "加载关系中…" : "Loading relationships…") : (zh ? "选择一条记忆查看关系。" : "Select a memory to see its relationships.")}
            </p>}
          {focus && <div className="mt-2 flex gap-2">
            <button className={button} disabled={edgeCursors.length < 2 || (!graph && !graphError)} onClick={() => {
              setGraph(null); setGraphError(false); setEdgeCursors(edgeCursors.slice(0, -1));
            }}>{zh ? "上一组关系" : "Previous relationships"}</button>
            <button className={button} disabled={graph?.next == null} onClick={() => {
              setEdgeCursors([...edgeCursors, graph!.next!]); setGraph(null); setGraphError(false);
            }}>{zh ? "下一组关系" : "Next relationships"}</button>
          </div>}
        </div>
      </div>
    </>}
  </section>;
}
