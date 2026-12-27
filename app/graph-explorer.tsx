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

const button = "min-h-[44px] min-w-[44px] rounded border border-line px-3 py-2 text-xs text-text hover:bg-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-40";
const input = "min-h-[44px] min-w-0 w-full rounded border border-line bg-ink px-3 py-2 text-sm text-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent";
// An HTTP 200 is not evidence of a usable graph. Reject malformed pages
// before they leave the retryable loading state or display incorrect links.
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validMemory(value: unknown): value is Memory {
  return record(value) && typeof value.id === "string" && !!value.id &&
    typeof value.content === "string" && typeof value.topic === "string" &&
    typeof value.archived === "boolean" && typeof value.invalidated === "boolean";
}
function validPage(value: unknown, after: string): value is Page {
  if (!record(value) || !Array.isArray(value.nodes) || value.nodes.length > 50 ||
      !value.nodes.every(validMemory)) return false;
  const nodes = value.nodes;
  return new Set(nodes.map(node => node.id)).size === nodes.length &&
    !nodes.some(node => node.id === after) &&
    (value.next === null || (typeof value.next === "string" && nodes.length === 50 &&
      value.next !== after && nodes.at(-1)?.id === value.next));
}
function validNeighbourhood(value: unknown, focus: string, after: number): value is Neighbourhood {
  if (!record(value) || !validMemory(value.center) || value.center.id !== focus ||
      !Array.isArray(value.neighbours) || value.neighbours.length > 40 ||
      !value.neighbours.every(validMemory) || !Array.isArray(value.edges) || value.edges.length > 40) return false;
  const ids = new Set(value.neighbours.map(node => node.id));
  if (ids.has(focus) || ids.size !== value.neighbours.length) return false;
  ids.add(focus);
  let previous = after;
  const related = new Set<string>();
  for (const edge of value.edges) {
    if (!record(edge) || typeof edge.id !== "number" || !Number.isSafeInteger(edge.id) || edge.id <= previous ||
        typeof edge.from_id !== "string" || typeof edge.to_id !== "string" ||
        !ids.has(edge.from_id) || !ids.has(edge.to_id) ||
        (edge.from_id !== focus && edge.to_id !== focus) ||
        typeof edge.kind !== "string" || !edge.kind) return false;
    related.add(edge.from_id === focus ? edge.to_id : edge.from_id);
    previous = edge.id;
  }
  related.delete(focus);
  return value.neighbours.every(node => related.has(node.id)) &&
    (value.next === null || (value.edges.length === 40 && value.next === previous && previous > after));
}

const WIDTH = 720;
const HEIGHT = 360;

function nodeLocations(graph: Neighbourhood) {
  const center = { x: WIDTH / 2, y: HEIGHT / 2 };
  const result = new Map<string, { x: number; y: number; number: number }>();
  const count = graph.neighbours.length;
  const innerCount = count > 18 ? Math.min(14, Math.ceil(count / 2)) : 0;
  graph.neighbours.forEach((node, index) => {
    const inner = index < innerCount;
    const ringIndex = inner ? index : index - innerCount;
    const ringCount = inner ? innerCount : count - innerCount;
    const angle = -Math.PI / 2 + 2 * Math.PI * (ringIndex + (inner ? 0.5 : 0)) / ringCount;
    result.set(node.id, {
      x: center.x + (inner ? 180 : 300) * Math.cos(angle),
      y: center.y + (inner ? 86 : 142) * Math.sin(angle),
      number: index + 1,
    });
  });
  result.set(graph.center.id, { ...center, number: 0 });
  return result;
}

function RelationMap({ graph, mode, zh, select }: { graph: Neighbourhood; mode: ThemeMode; zh: boolean; select: (id: string) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const mapViewport = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(100);
  const locations = nodeLocations(graph);

  useEffect(() => {
    const surface = canvas.current;
    const ctx = surface?.getContext("2d");
    if (!ctx || !surface) return;
    const colors = getComputedStyle(surface);
    const text = colors.getPropertyValue("--text").trim();
    const accent = colors.getPropertyValue("--accent").trim();
    const ink = colors.getPropertyValue("--ink").trim();
    const muted = colors.getPropertyValue("--muted").trim();
    const positions = nodeLocations(graph);
    // Render at twice the logical resolution so labels stay clear when zoomed.
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.strokeStyle = muted;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = 0.75;
    for (const edge of graph.edges) {
      const from = positions.get(edge.from_id);
      const to = positions.get(edge.to_id);
      if (!from || !to) continue;
      if (from === to) {
        ctx.beginPath();
        ctx.arc(from.x + 22, from.y - 20, 18, 0, Math.PI * 2);
        ctx.stroke();
        continue;
      }
      const angle = Math.atan2(to.y - from.y, to.x - from.x);
      const startRadius = from.number === 0 ? 18 : 13;
      const endRadius = to.number === 0 ? 18 : 13;
      const endX = to.x - Math.cos(angle) * endRadius;
      const endY = to.y - Math.sin(angle) * endRadius;
      ctx.beginPath();
      ctx.moveTo(from.x + Math.cos(angle) * startRadius, from.y + Math.sin(angle) * startRadius);
      ctx.lineTo(endX, endY);
      ctx.lineTo(endX - 9 * Math.cos(angle - 0.5), endY - 9 * Math.sin(angle - 0.5));
      ctx.moveTo(endX, endY);
      ctx.lineTo(endX - 9 * Math.cos(angle + 0.5), endY - 9 * Math.sin(angle + 0.5));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "bold 12px system-ui, sans-serif";
    const memories = new Map(graph.neighbours.map((node) => [node.id, node]));
    for (const [id, point] of positions) {
      const isCenter = id === graph.center.id;
      const node = isCenter ? graph.center : memories.get(id);
      ctx.beginPath();
      ctx.fillStyle = isCenter ? accent : ink;
      ctx.strokeStyle = isCenter ? accent : text;
      ctx.lineWidth = 2;
      ctx.setLineDash(node?.archived || node?.invalidated ? [3, 2] : []);
      ctx.arc(point.x, point.y, isCenter ? 17 : 12, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = isCenter ? ink : text;
      ctx.fillText(isCenter ? "●" : String(point.number), point.x, point.y);
    }
  }, [graph, mode]);

  function updateZoom(next: number) {
    const viewport = mapViewport.current;
    if (viewport) {
      const ratio = next / zoom;
      // Keep the currently viewed center stable when zooming.
      const x = (viewport.scrollLeft + viewport.clientWidth / 2) * ratio - viewport.clientWidth / 2;
      const y = (viewport.scrollTop + viewport.clientHeight / 2) * ratio - viewport.clientHeight / 2;
      setZoom(next);
      requestAnimationFrame(() => viewport.scrollTo(Math.max(0, x), Math.max(0, y)));
    } else setZoom(next);
  }

  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-semibold text-text">{zh ? "关系图" : "Relation map"}</span>
      <div className="ml-auto flex flex-wrap items-center gap-1">
        <button className={button} type="button" aria-label={zh ? "缩小关系图" : "Zoom out"} disabled={zoom === 100} onClick={() => updateZoom(zoom - 50)}>−</button>
        <span aria-live="polite" className="min-w-12 text-center font-mono text-xs text-muted">{zoom}%</span>
        <button className={button} type="button" aria-label={zh ? "放大关系图" : "Zoom in"} disabled={zoom === 200} onClick={() => updateZoom(zoom + 50)}>+</button>
        <button className={button} type="button" disabled={zoom === 100} onClick={() => updateZoom(100)}>{zh ? "重置缩放" : "Reset zoom"}</button>
      </div>
    </div>
    <div ref={mapViewport} data-testid="graph-map-viewport" tabIndex={0} role="region"
      aria-label={zh ? "可滚动关系图" : "Scrollable relation map"}
      className="max-h-[460px] min-w-0 overflow-auto rounded border border-line bg-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
      <canvas ref={canvas} width={WIDTH * 2} height={HEIGHT * 2} aria-hidden="true"
        className="block h-auto max-w-none cursor-pointer"
        style={{ width: zoom + "%" }}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          const x = (event.clientX - rect.left) * WIDTH / rect.width;
          const y = (event.clientY - rect.top) * HEIGHT / rect.height;
          let closest: string | undefined;
          let distance = 17;
          for (const [id, point] of locations) {
            if (point.number === 0) continue;
            const candidate = Math.hypot(point.x - x, point.y - y);
            if (candidate < distance) { distance = candidate; closest = id; }
          }
          if (closest) select(closest);
        }} />
    </div>
    <p className="text-xs leading-relaxed text-muted">
      {zh ? "中心圆点是当前记忆，编号圆点与下方关系对应；点击圆点或关系行可查看邻居。虚线表示已标记失效或归档记录。小屏幕可放大并滚动，或使用下方关系列表。" : "The center dot is the selected memory. Numbered dots match the relationship list; select a dot or a row to explore a neighbour. Dashed outlines mark invalidated or archived records. On small screens, zoom and scroll or use the relationship list below."}
    </p>
  </div>;
}

function MemoryBadge({ node, zh }: { node: Memory; zh: boolean }) {
  return <span title={zh ? "仅表示图谱接口的失效/归档标记，不判断有效时间。" : "Graph invalidation/archive flags only; no valid-time inference."} className="rounded-full border border-line px-2 py-0.5 text-[11px] text-muted">
    {node.archived ? (zh ? "已归档" : "Archived") : node.invalidated ? (zh ? "已标记失效" : "Historical") : (zh ? "未标记失效" : "Unflagged")}
  </span>;
}

export default function GraphExplorer({ locale, mode }: { locale: Locale; mode: ThemeMode }) {
  const zh = locale === "zh";
  const [enabled, setEnabled] = useState(false);
  const [cursors, setCursors] = useState([""]);
  const after = cursors.at(-1)!;
  const [page, setPage] = useState<Page | null>(null);
  const [focus, setFocus] = useState("");
  const [lookup, setLookup] = useState("");
  const [filter, setFilter] = useState("");
  const [edgeCursors, setEdgeCursors] = useState([0]);
  const edgeAfter = edgeCursors.at(-1)!;
  const [graph, setGraph] = useState<Neighbourhood | null>(null);
  const [pageError, setPageError] = useState(false);
  const [graphError, setGraphError] = useState(false);
  const [pageAttempt, setPageAttempt] = useState(0);
  const [graphAttempt, setGraphAttempt] = useState(0);
  const lookupInput = useRef<HTMLInputElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const focusDetailOnLoad = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    setPage(null);
    setPageError(false);
    void fetch("/api/graph?" + new URLSearchParams({ after }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Graph page unavailable");
        const data: unknown = await response.json();
        if (!validPage(data, after)) throw new Error("Invalid graph inventory");
        if (!abort.signal.aborted) setPage(data);
      })
      .catch(() => { if (!abort.signal.aborted) setPageError(true); });
    return () => abort.abort();
  }, [enabled, after, pageAttempt]);

  useEffect(() => {
    if (!enabled || !focus) return;
    const abort = new AbortController();
    setGraph(null);
    setGraphError(false);
    void fetch("/api/graph?" + new URLSearchParams({ focus, edge_after: String(edgeAfter) }), { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Relationships unavailable");
        const data: unknown = await response.json();
        if (!validNeighbourhood(data, focus, edgeAfter)) throw new Error("Invalid graph relationships");
        if (!abort.signal.aborted) setGraph(data);
      })
      .catch(() => { if (!abort.signal.aborted) setGraphError(true); });
    return () => abort.abort();
  }, [enabled, focus, edgeAfter, graphAttempt]);

  useEffect(() => {
    if (graph && focusDetailOnLoad.current) {
      focusDetailOnLoad.current = false;
      detailHeading.current?.focus();
    }
  }, [graph]);

  function select(id: string, moveFocus = false) {
    const target = id.trim();
    if (!target) return;
    setLookup(target);
    if (moveFocus) focusDetailOnLoad.current = true;
    if (target === focus && edgeAfter === 0) {
      if (graphError) setGraphAttempt(attempt => attempt + 1);
      else if (graph && moveFocus) {
        focusDetailOnLoad.current = false;
        detailHeading.current?.focus();
      }
      return;
    }
    setFocus(target);
    setGraph(null);
    setGraphError(false);
    setEdgeCursors([0]);
  }

  function clearSelection() {
    focusDetailOnLoad.current = false;
    setFocus("");
    setLookup("");
    setGraph(null);
    setGraphError(false);
    setEdgeCursors([0]);
    lookupInput.current?.focus();
  }

  const filtered = page?.nodes.filter(node => {
    const term = filter.trim().toLowerCase();
    return !term || [node.id, node.content, node.topic].some(value => value.toLowerCase().includes(term));
  }) ?? [];

  return <section className="mb-4 space-y-4 rounded-lg border border-line bg-panel p-4" data-testid="graph-explorer">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0 flex-1">
        <h2 className="text-base font-semibold text-text">{zh ? "记忆关系浏览器" : "Memory relationship explorer"}</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted">{zh ? "从真实记忆清单中选择一条记录，查看直接相连的记忆与关系方向。" : "Explore the actual memory inventory and trace the directed connections around a selected record."}</p>
      </div>
      <button className={button + " self-start"} onClick={() => setEnabled(value => !value)} aria-expanded={enabled}>
        {zh ? "浏览记忆关系" : "Browse memory relationships"} <span aria-hidden="true">{enabled ? "▴" : "▾"}</span>
      </button>
    </div>
    {enabled && <>
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); select(lookup, true); }}>
        <label className="min-w-0 flex-1 text-xs font-medium text-text">
          {zh ? "记忆 ID" : "Memory ID"}
          <input ref={lookupInput} aria-label={zh ? "记忆 ID" : "Memory ID"} placeholder={zh ? "输入完整记忆 ID" : "Enter an exact memory ID"}
            className={input + " mt-1"} value={lookup} maxLength={4096} onChange={event => setLookup(event.target.value)} />
        </label>
        <button className={button} disabled={!lookup.trim()} type="submit">{zh ? "定位" : "Find"}</button>
        {focus && <button className={button} type="button" onClick={clearSelection}>{zh ? "清除选择" : "Clear selection"}</button>}
      </form>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(220px,1fr)_minmax(0,2fr)]">
        <div data-testid="graph-inventory" className={`min-w-0 space-y-2 rounded border border-line bg-ink p-3 ${focus ? "order-2 lg:order-1" : ""}`}>
          <h3 className="text-sm font-semibold text-text">{zh ? "记忆清单" : "Memory inventory"}</h3>
          <p className="text-xs leading-relaxed text-muted">{zh ? "状态仅表示失效或归档标记，不代表有效时间。" : "Status badges reflect recorded flags, not valid-time status."}</p>
          <label className="block text-xs text-muted">
            {zh ? "筛选当前页" : "Filter current page"}
            <input aria-label={zh ? "筛选当前页" : "Filter current page"} value={filter} onChange={event => setFilter(event.target.value)}
              className={input + " mt-1"} placeholder={zh ? "内容、主题或 ID" : "Content, topic or ID"} maxLength={4096} />
          </label>
          {page && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
            <span role="status">{zh ? `本页显示 ${filtered.length} / ${page.nodes.length} 条` : `Showing ${filtered.length} of ${page.nodes.length} on this page`}</span>
            {filter && <button className={button} onClick={() => setFilter("")}>{zh ? "清除筛选" : "Clear filter"}</button>}
          </div>}
          {pageError ? <>
            <p role="alert" className="text-xs text-text">{zh ? "无法加载记忆。" : "Could not load memories."}</p>
            <button className={button} onClick={() => setPageAttempt(attempt => attempt + 1)}>{zh ? "重新加载清单" : "Retry inventory"}</button>
          </> : !page ? <p role="status" className="text-xs text-muted">{zh ? "加载中…" : "Loading…"}</p>
            : page.nodes.length === 0 ? <p className="text-xs text-muted">{zh ? "没有记忆。" : "No memories."}</p>
            : filtered.length === 0 ? <p className="text-xs text-muted">{zh ? "当前页无匹配项。可清除筛选或切换页面。" : "No matches on this page. Clear the filter or browse another page."}</p>
            : <ul className="max-h-[410px] space-y-2 overflow-auto">
              {filtered.map(node => <li key={node.id}>
                <button onClick={event => select(node.id, event.detail === 0)} aria-pressed={node.id === focus}
                  className={`block min-h-[44px] w-full rounded border px-3 py-2 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${node.id === focus ? "border-accent bg-panel" : "border-line hover:bg-panel"}`}>
                  <span className="line-clamp-3 break-words text-sm leading-snug text-text">{node.content || node.id}</span>
                  <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted">
                    {node.topic && <span className="break-all">{node.topic}</span>}
                    <MemoryBadge node={node} zh={zh} />
                  </span>
                  {node.content && <span className="mt-1 block break-all font-mono text-[11px] text-muted">{node.id}</span>}
                </button>
              </li>)}
            </ul>}
          <div className="flex flex-wrap items-center gap-2">
            <button className={button} disabled={cursors.length < 2 || (!page && !pageError)} onClick={() => {
              setPage(null); setPageError(false); setCursors(cursors.slice(0, -1));
            }}>{zh ? "上一页" : "Previous"}</button>
            <span className="text-xs text-muted">{zh ? `第 ${cursors.length} 页` : `Page ${cursors.length}`}</span>
            <button className={button} disabled={!page?.next} onClick={() => {
              setCursors([...cursors, page!.next!]); setPage(null); setPageError(false);
            }}>{zh ? "下一页" : "Next"}</button>
          </div>
        </div>
        <div data-testid="graph-detail" className={`min-w-0 space-y-3 rounded border border-line bg-panel p-3 ${focus ? "order-1 lg:order-2" : ""}`}>
          {graphError ? <>
            <p role="alert" className="text-xs text-text">{zh ? "无法加载这条记忆的关系。" : "Could not load relationships for this memory."}</p>
            <button className={button} onClick={() => setGraphAttempt(attempt => attempt + 1)}>{zh ? "重新加载关系" : "Retry relationships"}</button>
          </> : graph ? <>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
                  <strong>{zh ? "当前选择" : "Selected memory"}</strong>
                  <MemoryBadge node={graph.center} zh={zh} />
                </div>
                <h3 ref={detailHeading} tabIndex={-1} className="break-words text-base font-semibold text-text">{graph.center.content || graph.center.id}</h3>
                <p className="break-all font-mono text-xs text-muted">{graph.center.id}</p>
                {graph.center.topic && <p className="break-words text-xs text-muted">{zh ? "主题：" : "Topic: "}{graph.center.topic}</p>}
                <p className="text-xs text-muted">{zh ? `本组 ${graph.neighbours.length} 个邻居 · ${graph.edges.length} 条关系` : `${graph.neighbours.length} neighbours · ${graph.edges.length} relationships in this group`}</p>
              </div>
              {graph.edges.length ? <RelationMap key={graph.center.id + ":" + edgeAfter} graph={graph} mode={mode} zh={zh} select={select} />
                : <p className="rounded border border-line bg-ink p-3 text-xs text-muted">{zh ? "这条记忆没有关系。" : "This memory has no relationships."}</p>}
              {graph.edges.length > 0 && <ul aria-label={zh ? "关系列表" : "Relationship list"} className="max-h-64 space-y-2 overflow-auto">
                {graph.edges.map(edge => {
                  const outgoing = edge.from_id === focus;
                  const id = outgoing ? edge.to_id : edge.from_id;
                  const node = graph.neighbours.find(item => item.id === id) ?? graph.center;
                  const number = graph.neighbours.findIndex(item => item.id === id) + 1;
                  return <li key={edge.id} className="space-y-1 rounded border border-line bg-ink p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full border border-line px-2 py-0.5 font-mono text-muted">{number || "●"}</span>
                      <span className="break-all font-mono text-muted">{outgoing ? "→" : "←"} {edge.kind}</span>
                      {node.archived && <span className="text-muted">{zh ? "已归档" : "Archived"}</span>}
                      {node.invalidated && <span className="text-muted">{zh ? "已失效" : "Invalidated"}</span>}
                    </div>
                    <button className="block min-h-[44px] w-full break-words rounded px-1 py-2 text-left text-sm text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent" onClick={event => select(id, event.detail === 0)}>
                      {node.content || id}
                    </button>
                  </li>;
                })}
              </ul>}
            </> : <div className="rounded border border-line bg-ink p-4">
              <p role="status" className="text-sm text-muted">
                {focus ? (zh ? "加载关系中…" : "Loading relationships…") : (zh ? "选择一条记忆查看关系。" : "Select a memory to see its relationships.")}
              </p>
            </div>}
          {focus && <div className="flex flex-wrap items-center gap-2">
            <button className={button} disabled={edgeCursors.length < 2 || (!graph && !graphError)} onClick={() => {
              setGraph(null); setGraphError(false); setEdgeCursors(edgeCursors.slice(0, -1));
            }}>{zh ? "上一组关系" : "Previous relationships"}</button>
            <span className="text-xs text-muted">{zh ? `第 ${edgeCursors.length} 组` : `Group ${edgeCursors.length}`}</span>
            <button className={button} disabled={graph?.next == null} onClick={() => {
              setEdgeCursors([...edgeCursors, graph!.next!]); setGraph(null); setGraphError(false);
            }}>{zh ? "下一组关系" : "Next relationships"}</button>
          </div>}
        </div>
      </div>
    </>}
  </section>;
}
