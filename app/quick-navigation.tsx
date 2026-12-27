"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight, Search, X } from "lucide-react";
import type { Locale } from "./i18n";

export interface NavigationDestination {
  id: string;
  label: string;
  group: string;
  keywords: string;
  current: boolean;
  select: () => void;
}

interface QuickNavigationProps {
  locale: Locale;
  destinations: NavigationDestination[];
}

/** Local-only page navigation, never a database search or mutation. The native dialog
 * provides modal semantics, keyboard containment, and an Escape exit without dependencies. */
export default function QuickNavigation({ locale, destinations }: QuickNavigationProps) {
  const zh = locale === "zh";
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const matches = destinations.filter(item => {
    const haystack = (item.label + " " + item.group + " " + item.keywords).toLocaleLowerCase();
    return query.trim().toLocaleLowerCase().split(/\s+/).every(token => haystack.includes(token));
  });

  function open() {
    if (!dialog.current || dialog.current.open) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : trigger.current;
    setQuery("");
    dialog.current.showModal();
    field.current?.focus();
  }

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k" || event.repeat) return;
      event.preventDefault();
      open();
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  function choose(destination: NavigationDestination) {
    dialog.current?.close();
    destination.select();
  }

  return <>
    <button ref={trigger} type="button" data-testid="workspace-quick-nav" aria-haspopup="dialog"
      aria-label={zh ? "快速导航：打开页面" : "Jump to a page"} aria-keyshortcuts="Control+K Meta+K"
      className="workspace-jump-trigger flex min-h-9 items-center gap-2 rounded-md border border-line/60 bg-panel px-2.5 text-sm text-muted hover:border-accent hover:text-text" onClick={open}>
      <Search size={15} aria-hidden="true" className="shrink-0" />
      <span>{zh ? "快速导航" : "Jump to"}</span>
      <kbd className="hidden rounded border border-line/60 px-1 text-[10px] text-muted xl:inline" aria-hidden="true">Ctrl / ⌘ K</kbd>
    </button>
    <dialog ref={dialog} aria-labelledby="quick-nav-title" className="workspace-jump-dialog"
      onClose={() => {
        setQuery("");
        if (returnFocus.current?.isConnected && returnFocus.current.offsetParent !== null) returnFocus.current.focus();
        else trigger.current?.focus();
      }}
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <div className="workspace-jump-inner">
        <div className="flex items-center justify-between gap-3">
          <h2 id="quick-nav-title" className="text-base font-semibold text-text">{zh ? "打开页面" : "Jump to a page"}</h2>
          <button type="button" data-testid="workspace-quick-close" aria-label={zh ? "关闭快速导航" : "Close quick navigation"} onClick={() => dialog.current?.close()} className="flex min-h-10 min-w-10 items-center justify-center rounded-lg hover:bg-ink"><X size={20} aria-hidden="true" /></button>
        </div>
        <label htmlFor="workspace-jump-input" className="sr-only">{zh ? "搜索页面" : "Search pages"}</label>
        <input ref={field} id="workspace-jump-input" data-testid="workspace-jump-input" value={query} onChange={event => setQuery(event.target.value)}
          placeholder={zh ? "输入页面名称或关键词…" : "Search pages or keywords…"} type="search" autoComplete="off"
          className="mt-2 w-full rounded-lg border border-line bg-ink px-3 py-3 text-base text-text"
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            // A native search input otherwise consumes Escape to clear its text, leaving the modal open.
            if (event.key === "Escape") { event.preventDefault(); dialog.current?.close(); return; }
            if (event.key === "Enter" && matches.length > 0) { event.preventDefault(); choose(matches[0]); }
            if (event.key === "ArrowDown" && matches.length > 0) {
              event.preventDefault();
              dialog.current?.querySelector<HTMLButtonElement>("[data-jump-result]")?.focus();
            }
          }} />
        <div className="my-2 text-xs text-muted" aria-live="polite">{zh ? `${matches.length} 个页面 · 仅搜索导航，不检索数据库` : `${matches.length} pages · navigation only, not database search`}</div>
        <div className="workspace-jump-list" role="group" aria-label={zh ? "匹配页面" : "Matching pages"}
          onKeyDown={event => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-jump-result]"));
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (index < 0) return;
            event.preventDefault();
            if (event.key === "ArrowUp" && index === 0) field.current?.focus();
            else buttons[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
          }}>
          {matches.map(item => <button type="button" key={item.id} data-jump-result data-testid={"jump-" + item.id} onClick={() => choose(item)}
            aria-current={item.current ? "page" : undefined}
            className="workspace-jump-result flex w-full min-h-11 items-center justify-between gap-3 rounded-lg p-3 text-left hover:bg-ink">
            <span className="min-w-0"><span className="block font-medium text-text">{item.label}</span><span className="block text-xs text-muted">{item.group}</span></span>
            {item.current ? <span className="shrink-0 rounded-md border border-line px-1.5 py-0.5 text-xs text-muted">{zh ? "当前" : "Current"}</span> : <ArrowRight size={16} className="shrink-0 text-muted" aria-hidden="true" />}
          </button>)}
          {matches.length === 0 && <p role="status" className="p-4 text-center text-sm text-muted">{zh ? "没有匹配页面，请尝试其他关键词。" : "No matching pages. Try another keyword."}</p>}
        </div>
        <p className="mt-3 text-xs text-muted">{zh ? "↓ ↑ 选择 · Enter 打开 · Esc 关闭" : "↓ ↑ Navigate · Enter open · Esc close"}</p>
      </div>
    </dialog>
  </>;
}
