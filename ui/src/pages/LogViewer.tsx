import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownToLine,
  Download,
  Filter,
  Pause,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Toggle } from "@/components/ui/toggle";
import PageShell from "@/components/PageShell";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useGateway } from "@/gateway/hooks";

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
  debug: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
  info: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
  warn: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
  error: "bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300",
  fatal: "bg-red-200 text-red-900 dark:bg-red-900/60 dark:text-red-200",
};

const LOG_BUFFER_LIMIT = 2000;
const POLL_INTERVAL = 3000;

// ---------------------------------------------------------------------------
// Log line parser (mirrors OpenClaw native UI logic)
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
        const res = (await gw.request("logs.tail", {
          cursor: opts?.reset ? undefined : (cursorRef.current ?? undefined),
          limit: 500,
          maxBytes: 1_000_000,
        })) as {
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
    fetchLogs({ reset: true });
  }, [fetchLogs]);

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

  // Auto-scroll
  useEffect(() => {
    if (autoFollow && streamRef.current) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  }, [entries, autoFollow]);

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
    <PageShell padding="p-0">
      <div className="flex flex-col h-full">
        {/* Header */}
        <div className="p-6 pb-0 space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h1 className="text-2xl font-bold tracking-tight">System Logs</h1>
              <p className="text-sm text-muted-foreground mt-0.5">
                Gateway file logs (JSONL){logFile ? ` — ${logFile}` : ""}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setAutoFollow((f) => !f)}
                className="gap-1.5"
              >
                {autoFollow ? (
                  <><Pause className="w-3.5 h-3.5" /> Following</>
                ) : (
                  <><Play className="w-3.5 h-3.5" /> Paused</>
                )}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => fetchLogs({ reset: true })}
                disabled={loading}
                className="gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
                Refresh
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={handleExport}
                disabled={filtered.length === 0}
                className="gap-1.5"
              >
                <Download className="w-3.5 h-3.5" />
                Export
              </Button>
            </div>
          </div>

          {/* Search + level chips */}
          <div className="space-y-3">
            <div className="relative max-w-sm">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
              <Input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Filter logs..."
                className="pl-9 h-8"
              />
              {filterText && (
                <button
                  onClick={() => setFilterText("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {ALL_LEVELS.map((level) => (
                <button
                  key={level}
                  onClick={() => toggleLevel(level)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-all ${
                    levelFilters[level]
                      ? LEVEL_COLOURS[level]
                      : "bg-muted text-muted-foreground opacity-50"
                  }`}
                >
                  <span className="capitalize">{level}</span>
                  {levelCounts[level] ? (
                    <span className="text-[10px] opacity-70">{levelCounts[level]}</span>
                  ) : null}
                </button>
              ))}
            </div>
          </div>

          {/* Status messages */}
          {truncated && (
            <div className="text-xs text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded px-3 py-1.5">
              Log output truncated; showing latest chunk.
            </div>
          )}
          {error && (
            <div className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded px-3 py-1.5">
              {error}
            </div>
          )}
        </div>

        {/* Log stream */}
        <div className="flex-1 min-h-0 px-6 pb-6 pt-3">
          <div
            ref={streamRef}
            className="h-full overflow-auto rounded-lg border bg-zinc-950 text-zinc-100 font-mono text-xs"
          >
            {filtered.length === 0 ? (
              <div className="flex items-center justify-center h-full text-zinc-500">
                {loading ? "Loading logs..." : "No log entries"}
              </div>
            ) : (
              <div className="divide-y divide-zinc-800/50">
                {filtered.map((entry, i) => (
                  <div
                    key={i}
                    className="flex gap-3 px-3 py-1 hover:bg-zinc-900/60 items-start"
                  >
                    <span className="text-zinc-500 shrink-0 w-[70px] text-right tabular-nums">
                      {formatTime(entry.time)}
                    </span>
                    <span className="shrink-0 w-[48px]">
                      {entry.level ? (
                        <span
                          className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase leading-none ${LEVEL_COLOURS[entry.level]}`}
                        >
                          {entry.level}
                        </span>
                      ) : null}
                    </span>
                    {entry.subsystem && (
                      <span className="text-blue-400 shrink-0 max-w-[160px] truncate">
                        {entry.subsystem}
                      </span>
                    )}
                    <span className="text-zinc-200 break-all whitespace-pre-wrap min-w-0">
                      {entry.message ?? entry.raw}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Scroll-to-bottom button when not auto-following */}
            {!autoFollow && filtered.length > 0 && (
              <button
                onClick={() => {
                  if (streamRef.current) {
                    streamRef.current.scrollTop = streamRef.current.scrollHeight;
                  }
                }}
                className="sticky bottom-3 left-1/2 -translate-x-1/2 mx-auto block bg-zinc-800 hover:bg-zinc-700 text-zinc-300 rounded-full px-3 py-1.5 text-xs shadow-lg transition-colors"
              >
                <ArrowDownToLine className="w-3 h-3 inline mr-1" />
                Scroll to bottom
              </button>
            )}
          </div>
        </div>
      </div>
    </PageShell>
  );
}
