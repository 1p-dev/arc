/**
 * Floating debug panel that shows chat events in real time.
 *
 * Toggle: localStorage.setItem("chatDebug", "1") or call
 * window.__chatDebug.enable() from the console.
 *
 * Renders as a collapsible overlay at the bottom of the screen.
 * Injects bottom padding on <body> so page content remains scrollable.
 */

import { useEffect, useRef, useState } from "react";

/** Where the panel's filter text is kept between reloads. */
const FILTER_STORAGE_KEY = "chatDebug.filter";
import { chatDebug, type DebugEvent } from "@/lib/chat-debug";

const PANEL_HEIGHT = 280;
const COLLAPSED_HEIGHT = 28;

const CATEGORY_COLORS: Record<string, string> = {
  ws: "text-blue-400",
  ui: "text-brand-icon",
  fetch: "text-[hsl(var(--tone-success-fg))]",
  state: "text-[hsl(var(--tone-warning-fg))]",
};

function EventRow({ event }: { event: DebugEvent }) {
  const [expanded, setExpanded] = useState(false);
  const catColor = CATEGORY_COLORS[event.category] ?? "text-gray-400";

  return (
    <div className="font-mono text-[11px] leading-[18px] border-b border-white/5 hover:bg-white/5">
      <div
        className="flex gap-2 px-2 py-0.5 cursor-pointer"
        onClick={() => event.data != null && setExpanded(!expanded)}
      >
        <span className="text-gray-500 w-20 shrink-0 tabular-nums">
          {event.at.slice(11, 23)}
        </span>
        <span className="text-gray-600 w-10 shrink-0 text-right tabular-nums">
          +{event.delta}ms
        </span>
        <span className={`w-12 shrink-0 ${catColor} font-semibold`}>
          {event.category}
        </span>
        <span className="text-gray-300 w-36 shrink-0 truncate">
          {event.label}
        </span>
        <span className="text-gray-500 truncate flex-1">
          {event.summary}
        </span>
        {event.runId && (
          <span className="text-gray-600 shrink-0">
            {event.runId.slice(-6)}
          </span>
        )}
      </div>
      {expanded && event.data != null && (
        <pre className="px-14 pb-1 text-gray-500 text-[10px] whitespace-pre-wrap max-h-[200px] overflow-y-auto">
          {typeof event.data === "string" ? event.data : JSON.stringify(event.data, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function ChatDebugPanel() {
  const [events, setEvents] = useState<DebugEvent[]>([]);
  const [visible, setVisible] = useState(chatDebug.enabled);
  const [collapsed, setCollapsed] = useState(false);
  const [paused, setPaused] = useState(false);
  // The filter is remembered across reloads: a debugging session usually
  // watches one family of events, and retyping it on every reload got old.
  const [filter, setFilter] = useState(() => {
    try {
      return localStorage.getItem(FILTER_STORAGE_KEY) ?? "";
    } catch {
      return "";
    }
  });
  useEffect(() => {
    try {
      if (filter) localStorage.setItem(FILTER_STORAGE_KEY, filter);
      else localStorage.removeItem(FILTER_STORAGE_KEY);
    } catch {
      /* storage unavailable: the filter lives for this page only */
    }
  }, [filter]);
  const [panelHeight, setPanelHeight] = useState(PANEL_HEIGHT);
  const scrollRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);

  // Draggable bottom border to resize
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragRef.current) return;
      const delta = e.clientY - dragRef.current.startY;
      setPanelHeight(Math.max(80, Math.min(window.innerHeight * 0.8, dragRef.current.startH + delta)));
    };
    const onUp = () => { dragRef.current = null; };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  // Sync CSS variable for layout
  useEffect(() => {
    const h = visible ? (collapsed ? COLLAPSED_HEIGHT : panelHeight) : 0;
    document.documentElement.style.setProperty("--debug-panel-h", `${h}px`);
    return () => {
      document.documentElement.style.setProperty("--debug-panel-h", "0px");
    };
  }, [visible, collapsed, panelHeight]);

  // Subscribe to new events
  useEffect(() => {
    setEvents([...chatDebug.getEvents()]);

    const unsub = chatDebug.subscribe((event) => {
      if (!paused) {
        setEvents((prev) => [...prev.slice(-1999), event]);
      }
    });

    const interval = setInterval(() => {
      setVisible(chatDebug.enabled);
    }, 2000);

    return () => {
      unsub();
      clearInterval(interval);
    };
  }, [paused]);

  // Auto-scroll to bottom
  useEffect(() => {
    if (autoScrollRef.current && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [events]);

  if (!visible) return null;

  const filtered = filter
    ? events.filter(
        (e) =>
          e.label.includes(filter) ||
          e.category.includes(filter) ||
          e.summary.includes(filter),
      )
    : events;

  const height = collapsed ? COLLAPSED_HEIGHT : panelHeight;

  return (
    <div
      className="fixed top-0 left-0 right-0 z-[9999] bg-gray-950/95 backdrop-blur text-white"
      style={{ height: `${height}px` }}
    >
      {/* Header -- always visible */}
      <div
        className="flex items-center gap-2 px-3 border-b border-white/10 bg-gray-900/50 cursor-pointer select-none"
        style={{ height: `${COLLAPSED_HEIGHT}px` }}
        onDoubleClick={() => setCollapsed(!collapsed)}
      >
        <button
          type="button"
          onClick={() => setCollapsed(!collapsed)}
          className="text-[10px] text-gray-400 hover:text-white w-4"
        >
          {collapsed ? "▲" : "▼"}
        </button>
        <span className="text-xs font-semibold text-gray-300">Chat Debug</span>
        <span className="text-[10px] text-gray-500">{filtered.length}</span>

        {!collapsed && (
          <>
            <input
              type="text"
              placeholder="filter..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="ml-2 px-2 py-0.5 text-[11px] bg-gray-800 border border-gray-700 rounded text-gray-300 w-32 outline-none focus:border-blue-500"
            />
            <div className="flex-1" />
            <button
              type="button"
              onClick={() => setPaused(!paused)}
              className={`text-[10px] px-2 py-0.5 rounded ${paused ? "bg-[hsl(var(--status-warn))]" : "bg-gray-700"} hover:bg-gray-600`}
            >
              {paused ? "Paused" : "Pause"}
            </button>
            <button
              type="button"
              onClick={() => { chatDebug.clear(); setEvents([]); }}
              className="text-[10px] px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => {
                const lines = filtered.map((event) =>
                  JSON.stringify({
                    at: event.at,
                    atMs: event.atMs,
                    seq: event.seq,
                    deltaMs: event.delta,
                    category: event.category,
                    label: event.label,
                    sessionKey: event.sessionKey,
                    runId: event.runId,
                    gatewaySeq: event.gatewaySeq,
                    summary: event.summary,
                    data: event.data,
                  }),
                );
                navigator.clipboard.writeText(lines.join("\n"));
              }}
              className="text-[10px] px-2 py-0.5 rounded bg-gray-700 hover:bg-blue-600"
            >
              Copy JSONL
            </button>
          </>
        )}

        {collapsed && <div className="flex-1" />}

        <button
          type="button"
          onClick={() => { chatDebug.disable(); setVisible(false); }}
          className="text-[10px] px-2 py-0.5 rounded bg-gray-700 hover:bg-destructive"
        >
          ✕
        </button>
      </div>

      {/* Event list -- hidden when collapsed */}
      {!collapsed && (
        <div
          ref={scrollRef}
          className="overflow-y-auto"
          style={{ height: `${panelHeight - COLLAPSED_HEIGHT - 4}px` }}
          onScroll={() => {
            if (!scrollRef.current) return;
            const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
            autoScrollRef.current = scrollHeight - scrollTop - clientHeight < 40;
          }}
        >
          {filtered.map((e) => (
            <EventRow key={e.seq} event={e} />
          ))}
          {filtered.length === 0 && (
            <div className="text-center text-gray-500 text-xs py-8">
              No events captured yet. Send a message to start.
            </div>
          )}
        </div>
      )}
      {/* Drag handle at bottom border */}
      {!collapsed && (
        <div
          className="absolute bottom-0 left-0 right-0 h-1 cursor-ns-resize bg-white/10 hover:bg-blue-500/50 transition-colors"
          onPointerDown={(e) => {
            dragRef.current = { startY: e.clientY, startH: panelHeight };
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
          }}
        />
      )}
    </div>
  );
}
