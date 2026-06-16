import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Download,
  FileText,
  Pause,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

interface LogEntry {
  raw: string;
  time?: string | null;
  level?: LogLevel | null;
  subsystem?: string | null;
  message?: string | null;
}

const ALL_LEVELS: LogLevel[] = ["trace", "debug", "info", "warn", "error", "fatal"];

const LEVEL_COLOURS: Record<LogLevel, string> = {
  trace: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400",
  debug: "bg-sky-100 text-[hsl(var(--status-running))] dark:bg-sky-900/40 dark:text-[hsl(var(--status-running))]",
  info: "bg-emerald-100 text-[hsl(var(--status-done))] dark:bg-emerald-900/40 dark:text-[hsl(var(--status-done))]",
  warn: "bg-amber-100 text-[hsl(var(--status-warn))] dark:bg-amber-900/40 dark:text-[hsl(var(--status-warn))]",
  error: "bg-red-100 text-destructive dark:bg-red-900/40 dark:text-destructive",
  fatal: "bg-red-200 text-red-900 dark:bg-red-900/60 dark:text-red-200",
};

const LOG_BUFFER_LIMIT = 2000;
const POLL_INTERVAL = 3000;

// ---------------------------------------------------------------------------
// Log line parser (mirrors EasyClaw native UI logic)
// ---------------------------------------------------------------------------

const VALID_LEVELS = new Set<string>(ALL_LEVELS);

function normaliseLevel(value: unknown): LogLevel | null {
  if (typeof value !== "string") return null;
  const low = value.toLowerCase();
  return VALID_LEVELS.has(low) ? (low as LogLevel) : null;
}

function parseMaybeJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) return null;
  try {
    const p = JSON.parse(t);
    return p && typeof p === "object" ? p : null;
  } catch {
    return null;
  }
}

function parseLogLine(line: string): LogEntry {
  if (!line.trim()) return { raw: line, message: line };
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    const meta =
      obj && typeof obj._meta === "object" && obj._meta !== null
        ? (obj._meta as Record<string, unknown>)
        : null;

    const time =
      typeof obj.time === "string"
        ? obj.time
        : typeof meta?.date === "string"
          ? (meta.date as string)
          : null;

    const level = normaliseLevel(meta?.logLevelName ?? meta?.level);

    const contextCandidate =
      typeof obj["0"] === "string"
        ? (obj["0"] as string)
        : typeof meta?.name === "string"
          ? (meta.name as string)
          : null;

    const contextObj = parseMaybeJson(contextCandidate);
    let subsystem: string | null = null;
    if (contextObj) {
      subsystem =
        typeof contextObj.subsystem === "string"
          ? contextObj.subsystem
          : typeof contextObj.module === "string"
            ? (contextObj.module as string)
            : null;
    }
    if (!subsystem && contextCandidate && contextCandidate.length < 120) {
      subsystem = contextCandidate;
    }

    let message: string | null = null;
    if (typeof obj["1"] === "string") message = obj["1"] as string;
    else if (typeof obj["2"] === "string") message = obj["2"] as string;
    else if (!contextObj && typeof obj["0"] === "string") message = obj["0"] as string;
    else if (typeof obj.message === "string") message = obj.message as string;

    return { raw: line, time, level, subsystem, message: message ?? line };
  } catch {
    return { raw: line, message: line };
  }
}

// ---------------------------------------------------------------------------
// Time formatter
// ---------------------------------------------------------------------------

function formatTime(value?: string | null): string {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleTimeString();
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export default function LogViewer() {
  const gw = useGateway();
  const { status } = useGatewayStatus();

  // State
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [logFile, setLogFile] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const cursorRef = useRef<number | null>(null);

  // Filters
  const [filterText, setFilterText] = useState("");
  const [levelFilters, setLevelFilters] = useState<Record<LogLevel, boolean>>(
    () => Object.fromEntries(ALL_LEVELS.map((l) => [l, true])) as Record<LogLevel, boolean>,
  );

  // Auto-follow
  const [autoFollow, setAutoFollow] = useState(true);
  const streamRef = useRef<HTMLDivElement>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Subtitle
  usePageSubtitle(`${entries.length} entries`);

  // ------ Fetch logs ------

  const fetchLogs = useCallback(
    async (opts?: { reset?: boolean; quiet?: boolean }) => {
      if (gw.status !== "connected") return;
      if (!opts?.quiet) setLoading(true);
      setError(null);
      try {
        const frame = await gw.request("logs.tail", {
          cursor: opts?.reset ? undefined : (cursorRef.current ?? undefined),
          limit: 500,
          maxBytes: 1_000_000,
        });
        if (!frame.ok) {
          setError(frame.error?.message ?? "Request failed");
          return;
        }
        const res = (frame.payload ?? {}) as {
          file?: string;
          cursor?: number;
          lines?: unknown;
          truncated?: boolean;
          reset?: boolean;
        };

        const lines = Array.isArray(res.lines)
          ? res.lines.filter((l): l is string => typeof l === "string")
          : [];

        const parsed = lines.map(parseLogLine);
        const shouldReset = Boolean(opts?.reset || res.reset || cursorRef.current == null);

        setEntries((prev) =>
          shouldReset ? parsed : [...prev, ...parsed].slice(-LOG_BUFFER_LIMIT),
        );

        if (typeof res.cursor === "number") cursorRef.current = res.cursor;
        if (typeof res.file === "string") setLogFile(res.file);
        setTruncated(Boolean(res.truncated));
      } catch (err) {
        setError(String(err));
      } finally {
        if (!opts?.quiet) setLoading(false);
      }
    },
    [gw],
  );

  // Initial load
  useEffect(() => {
    if (status === "connected") fetchLogs({ reset: true });
  }, [status, fetchLogs]);

  // Polling
  useEffect(() => {
    if (!autoFollow) {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = setInterval(() => fetchLogs({ quiet: true }), POLL_INTERVAL);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [autoFollow, fetchLogs]);

  // Auto-scroll: scroll to bottom when new entries arrive and following
  useEffect(() => {
    if (autoFollow && streamRef.current) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  }, [entries, autoFollow]);

  // Pause auto-follow when user scrolls up, resume when they scroll to bottom
  const handleStreamScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (!atBottom && autoFollow) setAutoFollow(false);
    if (atBottom && !autoFollow) setAutoFollow(true);
  }, [autoFollow]);

  // ------ Filtering ------

  const needle = filterText.trim().toLowerCase();
  const filtered = entries.filter((entry) => {
    if (entry.level && !levelFilters[entry.level]) return false;
    if (!needle) return true;
    const haystack = [entry.message, entry.subsystem, entry.raw]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });

  // ------ Level toggle ------

  const toggleLevel = (level: LogLevel) =>
    setLevelFilters((prev) => ({ ...prev, [level]: !prev[level] }));

  // ------ Export ------

  const handleExport = () => {
    const text = filtered.map((e) => e.raw).join("\n");
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `logs-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ------ Level counts ------

  const levelCounts = entries.reduce(
    (acc, e) => {
      if (e.level) acc[e.level] = (acc[e.level] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>,
  );

  // ------ Render ------

  return (
    <PageShell maxWidth="full" padding="p-3 sm:p-6" className="flex flex-col">
      <div className="space-y-6 flex-1 min-h-0 flex flex-col">
      {/* Page header — matches Sigma standard (icon chip + title + sub-text) */}
      <PageHeader
        icon={FileText}
        title="System Logs"
        description="Tail the gateway log stream. Filter by level or text, pause to inspect a moment, or export the current view."
      />
      {/* Toolbar — two rows on mobile (search + actions on row 1, level
          chips on row 2) so the INFO/WARN/ERROR pills don't get clipped
          fighting the search input for space. */}
      <div className="shrink-0 border border-border bg-card rounded-lg px-3 sm:px-4 py-2.5 sm:py-3 space-y-2 sm:space-y-0">
        <div className="flex items-center gap-2 sm:gap-3">
          {/* Filter input */}
          <div className="relative flex-1 min-w-0 sm:max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter logs..."
              className="pl-9 h-8 sm:h-9"
            />
            {filterText && (
              <button
                onClick={() => setFilterText("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Level chips on desktop, hidden on mobile (second row instead) */}
          <div className="hidden sm:flex items-center gap-1.5 overflow-x-auto scrollbar-none">
            {ALL_LEVELS.map((level) => (
              <button
                key={level}
                onClick={() => toggleLevel(level)}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-semibold uppercase tracking-wide whitespace-nowrap transition-colors ${
                  levelFilters[level]
                    ? LEVEL_COLOURS[level]
                    : "bg-muted text-muted-foreground/60"
                }`}
              >
                {level}
                {levelCounts[level] ? (
                  <span className="font-normal opacity-70">{levelCounts[level]}</span>
                ) : null}
              </button>
            ))}
          </div>

          {/* Actions */}
          <div className="flex items-center gap-1 sm:gap-1.5 ml-auto shrink-0">
            <span className="text-[11px] sm:text-xs text-muted-foreground tabular-nums mr-0.5 sm:mr-1">
              {filtered.length.toLocaleString()}{filtered.length !== entries.length ? ` / ${entries.length.toLocaleString()}` : ""}
            </span>

            <Button
              variant={autoFollow ? "default" : "ghost"}
              size="icon"
              className="h-8 w-8 sm:h-9 sm:w-9"
              onClick={() => setAutoFollow((f) => !f)}
              title={autoFollow ? "Following — click to pause" : "Paused — click to follow"}
            >
              {autoFollow ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            </Button>

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 sm:h-9 sm:w-9"
              onClick={() => fetchLogs({ reset: true })}
              disabled={loading}
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </Button>

            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 sm:h-9 sm:w-9"
              onClick={handleExport}
              disabled={filtered.length === 0}
              title="Export logs"
            >
              <Download className="w-4 h-4" />
            </Button>
          </div>
        </div>

        {/* Level chips — mobile-only row so they can use the full width */}
        <div className="sm:hidden flex items-center gap-1 overflow-x-auto scrollbar-none -mx-1 px-1">
          {ALL_LEVELS.map((level) => (
            <button
              key={level}
              onClick={() => toggleLevel(level)}
              className={`shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[10px] font-semibold uppercase tracking-wide whitespace-nowrap transition-colors ${
                levelFilters[level]
                  ? LEVEL_COLOURS[level]
                  : "bg-muted text-muted-foreground/60"
              }`}
            >
              {level}
              {levelCounts[level] ? (
                <span className="font-normal opacity-70">{levelCounts[level]}</span>
              ) : null}
            </button>
          ))}
        </div>

        {/* Status banners */}
        {(truncated || error) && (
          <div className="mt-2 space-y-1.5">
            {truncated && (
              <p className="text-xs text-muted-foreground">
                Log output truncated — showing latest chunk.
              </p>
            )}
            {error && (
              <p className="text-xs text-destructive">{error}</p>
            )}
          </div>
        )}
      </div>

      {/* Log stream — fills all remaining viewport height. The previous
          `relative p-4` parent + `absolute inset-4` child was a 32px gap
          that hid the stream behind the toolbar on short viewports;
          using normal flex sizing instead so the stream is always
          visible and the empty-state copy renders. */}
      <div className="flex-1 min-h-0 mt-2 sm:mt-4 min-w-0 relative">
        <div
          ref={streamRef}
          onScroll={handleStreamScroll}
          className="h-full w-full overflow-auto bg-card font-mono text-xs leading-[1.65] rounded-lg border border-border shadow-sm"
          style={{ scrollbarGutter: "stable" }}
        >
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 h-full min-h-[160px] text-muted-foreground text-sm px-4 text-center">
              {loading ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin opacity-60" />
                  <span>Loading logs…</span>
                </>
              ) : entries.length === 0 ? (
                <>
                  <span className="font-medium text-foreground">No log entries yet</span>
                  <span className="text-xs">Waiting for the gateway to emit a log line. The stream tails live.</span>
                </>
              ) : (
                <>
                  <span className="font-medium text-foreground">No entries match the filter</span>
                  <span className="text-xs">Try a different level or clear the search.</span>
                </>
              )}
            </div>
          ) : (
            <>
              {/* Mobile: each entry stacks — time + level + source on a
                  compact header row, message wraps full-width below.
                  Word-break (not char-break) so we don't see one letter
                  per line. */}
              <ul className="sm:hidden divide-y divide-border/40">
                {filtered.map((entry, i) => (
                  <li key={i} className="px-2.5 py-1.5">
                    <div className="flex items-center gap-1.5 mb-0.5 text-[11px]">
                      <span className="text-muted-foreground tabular-nums shrink-0">
                        {formatTime(entry.time)}
                      </span>
                      {entry.level && (
                        <span
                          className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase leading-none shrink-0 ${LEVEL_COLOURS[entry.level]}`}
                        >
                          {entry.level}
                        </span>
                      )}
                      {entry.subsystem && (
                        <span className="text-[hsl(var(--status-running))] truncate min-w-0">
                          {entry.subsystem}
                        </span>
                      )}
                    </div>
                    <div className="text-foreground whitespace-pre-wrap break-words leading-snug">
                      {entry.message ?? entry.raw}
                    </div>
                  </li>
                ))}
              </ul>
              {/* Desktop: 4-column table for fast scanning. */}
              <table className="hidden sm:table w-full border-collapse">
                <tbody>
                  {filtered.map((entry, i) => (
                    <tr key={i} className="hover:bg-muted/40 border-b border-border/40">
                      <td className="text-muted-foreground w-[76px] text-right tabular-nums px-2.5 py-1 whitespace-nowrap align-top select-none">
                        {formatTime(entry.time)}
                      </td>
                      <td className="w-[54px] px-1 py-1 align-top">
                        {entry.level ? (
                          <span
                            className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase leading-none ${LEVEL_COLOURS[entry.level]}`}
                          >
                            {entry.level}
                          </span>
                        ) : null}
                      </td>
                      <td className="text-[hsl(var(--status-running))] w-[150px] max-w-[150px] truncate px-1.5 py-1 align-top">
                        {entry.subsystem ?? ""}
                      </td>
                      <td className="text-foreground px-2.5 py-1 whitespace-pre-wrap break-words align-top">
                        {entry.message ?? entry.raw}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>

        {/* Scroll-to-bottom FAB when not following — bottom-left to clear chat widget */}
        {!autoFollow && filtered.length > 0 && (
          <Button
            size="sm"
            onClick={() => {
              if (streamRef.current) {
                streamRef.current.scrollTop = streamRef.current.scrollHeight;
              }
              setAutoFollow(true);
            }}
            className="absolute bottom-8 left-8 gap-1.5 shadow-lg z-10"
          >
            <ArrowDownToLine className="w-3.5 h-3.5" />
            Follow
          </Button>
        )}
      </div>
      </div>
    </PageShell>
  );
}
