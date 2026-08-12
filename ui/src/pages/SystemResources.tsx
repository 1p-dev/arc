import { useCallback, useEffect, useRef, useState } from "react";
import { Cpu } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import PageShell from "@/components/PageShell";
import { PageHeader } from "@/components/PageHeader";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useSystemResources } from "@/monitors/hooks";
import { formatBytes } from "@/lib/bytes";
import {
  displayProcessName,
  isStale,
  pressureTone,
  type BrowserResourceStatus,
  type PressureState,
} from "@/monitors/system-resources";

/**
 * /manage/system — the resource monitor page (#138 phase 1).
 *
 * Live snapshot strip (via the shared SystemResourcesMonitor), history charts
 * over `system.resources.history`, pressure/boot annotations from
 * `system.resources.events`, and the top-processes table from the snapshot.
 *
 * recharts is imported HERE ONLY — this page is route-lazy (App.tsx), which
 * keeps the chart library out of the initial bundle. The topbar chip uses a
 * hand-rolled SVG sparkline instead.
 */

// ---------------------------------------------------------------------------
// Wire mirrors (system.resources.history / .events)
// ---------------------------------------------------------------------------

interface HistorySample {
  atMs: number;
  /** Working-set bytes. */
  memUsedBytes: number | null;
  memPeakBytes: number | null;
  memLimitBytes: number | null;
  cpuPercent: number | null;
  cpuThrottledPercent: number | null;
  activeTasks: number | null;
  queuedTasks: number | null;
  processCount: number | null;
  stateLevel: number;
  state: PressureState;
}

interface ResourceEventRow {
  id: number;
  atMs: number;
  kind: string;
  detail: Record<string, unknown> | null;
}

// Range picker: raw samples only for the shortest window (raw retention is
// 2h); minute rollups up to a day; ten-minute rollups beyond (48h/30d
// retention respectively). Resolutions are seconds-per-bucket on the wire.
const RANGES = [
  { key: "1h", label: "1h", ms: 3_600_000, resolution: 0 },
  { key: "6h", label: "6h", ms: 6 * 3_600_000, resolution: 60 },
  { key: "24h", label: "24h", ms: 24 * 3_600_000, resolution: 60 },
  { key: "7d", label: "7d", ms: 7 * 86_400_000, resolution: 600 },
  { key: "30d", label: "30d", ms: 30 * 86_400_000, resolution: 600 },
] as const;

type RangeKey = (typeof RANGES)[number]["key"];

// ---------------------------------------------------------------------------
// Local copies of the Settings page display patterns (page-private there)
// ---------------------------------------------------------------------------

function Metric({
  label,
  value,
  sub,
  href,
  ariaLabel,
}: {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  href?: string;
  ariaLabel?: string;
}) {
  const content = (
    <>
      <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="text-sm font-medium mt-0.5 tabular-nums text-foreground">{value}</div>
      {sub && <div className="text-[11px] text-muted-foreground mt-0.5">{sub}</div>}
    </>
  );

  return href ? (
    <Link
      to={href}
      aria-label={ariaLabel}
      className="rounded-lg border border-border bg-card px-3 py-2.5 transition-colors hover:border-brand-icon/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {content}
    </Link>
  ) : (
    <div className="rounded-lg border border-border bg-card px-3 py-2.5">
      {content}
    </div>
  );
}

type StatusToneKey = "ok" | "warn" | "bad" | "unknown";

function StatusPill({ tone, label }: { tone: StatusToneKey; label: string }) {
  const styles: Record<StatusToneKey, { dot: string; bg: string; text: string }> = {
    ok: {
      dot: "bg-[hsl(var(--status-running))]",
      bg: "bg-[hsl(var(--status-running)/0.10)]",
      text: "text-[hsl(var(--status-running))]",
    },
    warn: {
      dot: "bg-[hsl(var(--status-warn))]",
      bg: "bg-[hsl(var(--status-warn)/0.10)]",
      text: "text-[hsl(var(--status-warn))]",
    },
    bad: { dot: "bg-destructive", bg: "bg-destructive/10", text: "text-destructive" },
    unknown: { dot: "bg-muted-foreground", bg: "bg-muted", text: "text-muted-foreground" },
  };
  const s = styles[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${s.bg} ${s.text}`}
    >
      <span aria-hidden="true" className={`inline-block w-1.5 h-1.5 rounded-full ${s.dot}`} />
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Chart helpers
// ---------------------------------------------------------------------------

const TOOLTIP_STYLE = {
  backgroundColor: "hsl(var(--card))",
  border: "1px solid hsl(var(--border))",
  borderRadius: "8px",
  fontSize: "12px",
} as const;

function makeTimeTickFormatter(rangeMs: number): (ts: number) => string {
  const showDate = rangeMs > 24 * 3_600_000;
  return (ts: number) => {
    const d = new Date(ts);
    return showDate
      ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
      : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  };
}

/** Evenly spaced X ticks across the REQUESTED window. The axis domain is
 *  pinned to the selected range (not the data extent) so switching 1h/6h/24h
 *  visibly rescales the axis even while the store only holds a short history
 *  (fresh deploy: every range returns the same half hour of samples, and with
 *  a data-extent domain the times never changed -- the reported bug). */
function makeWindowTicks(fromMs: number, toMs: number): number[] {
  const span = toMs - fromMs;
  const count = 5;
  return Array.from({ length: count }, (_, i) => Math.round(fromMs + (span * i) / (count - 1)));
}

function tooltipLabel(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** ReferenceLine annotations for pressure flips and boots. Returned as an
 *  array (never a fragment -- recharts matches direct children by type). */
function eventLines(events: ResourceEventRow[]): JSX.Element[] {
  return events
    .filter(
      (e) =>
        e.kind === "pressure" ||
        e.kind === "boot" ||
        e.kind === "disk-pressure" ||
        e.kind === "browser-session-release" ||
        e.kind === "browser-orphan-reap",
    )
    .map((e) => {
      const to = String((e.detail as { to?: unknown } | null)?.to ?? "");
      const label =
        e.kind === "boot"
          ? "boot"
          : e.kind === "disk-pressure"
            ? `disk ${to}`
            : e.kind === "browser-session-release"
              ? "browser released"
              : e.kind === "browser-orphan-reap"
                ? "browser cleanup"
                : to;
      const serious = to === "high" || to === "critical";
      return (
        <ReferenceLine
          key={`evt-${e.id}`}
          x={e.atMs}
          stroke={serious ? "hsl(var(--destructive))" : "hsl(var(--muted-foreground))"}
          strokeOpacity={0.5}
          strokeDasharray="3 3"
          label={{
            value: label,
            position: "insideTopLeft",
            fontSize: 10,
            fill: "hsl(var(--muted-foreground))",
          }}
        />
      );
    });
}

function ChartEmpty({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full flex items-center justify-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}

const RESOURCE_SECTION_IDS = new Set([
  "memory",
  "cpu",
  "disk",
  "browser-processes",
  "top-processes",
]);
const RESOURCE_SECTION_HIGHLIGHT_MS = 3_000;

function resourceSectionClassName(id: string, highlightedId: string | null): string {
  return [
    "scroll-mt-6 border-t border-border pt-6 outline outline-2 outline-offset-[5px] transition-[outline-color] motion-reduce:transition-none",
    highlightedId === id ? "outline-ring duration-0" : "outline-transparent duration-700",
  ].join(" ");
}

function formatElapsed(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < 60_000) return "under a minute";
  const minutes = Math.floor(safeMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function browserSessionState(
  session: BrowserResourceStatus["sessions"][number],
): { label: string; tone: StatusToneKey } {
  if (!session.ready) return { label: "starting", tone: "unknown" };
  if (session.activeCalls > 0) return { label: "in use", tone: "ok" };
  return { label: "warm", tone: "unknown" };
}

function browserTabLabel(count: number): string {
  return `${count} ${count === 1 ? "tab" : "tabs"}`;
}

function browserProcessLabel(count: number): string {
  return `${count} ${count === 1 ? "process" : "processes"}`;
}

function browserProfileAgentUseLabel(
  profile: NonNullable<BrowserResourceStatus["profiles"]>[number],
): string {
  if (profile.activeCalls > 0) {
    return profile.transport === "cdp"
      ? profile.activeCalls === 1
        ? "Active now"
        : `${profile.activeCalls} active now`
      : `${profile.activeCalls} in use`;
  }
  if (profile.transport === "cdp") {
    return profile.connectionCount > 0 ? "Agent attached" : "No agent attached";
  }
  if (profile.connectionCount === 0) {
    return "No warm session";
  }
  return profile.connectionCount === 1 ? "1 warm" : `${profile.connectionCount} warm`;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const SYSTEM_ASSIST_DEF = defineAssist({
  id: "manage-system",
  title: "Resources",
  coverage: {
    level: "partial",
    notes:
      "The agent can inspect the same live resource and ownership-safe browser diagnostics, explain " +
      "gateway memory and command reservations, and read recent cleanup events. The charts remain a " +
      "visual page view. This page is read-only; monitoring and browser cleanup run automatically.",
  },
  summary:
    "The Resources page: the machine's live resource monitor. Memory used against the machine's limit, " +
    "CPU, a pressure state (ok / elevated / high / critical), history graphs with pressure and restart " +
    "markers, managed Chrome runtime and tab state, agent use and the ownership-proved browser " +
    "process footprint, the processes using the most memory, Easy's own runtime split, protected command memory, " +
    "and disk usage with grower attribution. The header gauge links straight to each detailed section.",
  context:
    "The `ui-system` skill is the page layer. For a live reading or a recommendation while the operator " +
    "is elsewhere, the `resource_status` tool returns the live snapshot, managed-browser lifecycle, " +
    "recent automatic releases, and memory diagnosis without exposing browser paths or command text.",
  skills: ["ui-system"],
  panel: {
    title: "Resources",
    placeholder: "Ask about your machine's load…",
  },
});

export default function SystemResources() {
  useAssistDefinition(SYSTEM_ASSIST_DEF, "page");
  const location = useLocation();
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const features = useFeatures();
  const { data } = useSystemResources();

  const [rangeKey, setRangeKey] = useState<RangeKey>("1h");
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[0];

  const [samples, setSamples] = useState<HistorySample[]>([]);
  const [events, setEvents] = useState<ResourceEventRow[]>([]);
  const [highlightedSectionId, setHighlightedSectionId] = useState<string | null>(null);
  // The window the charts' X axes span -- set together with the samples it
  // was fetched for, so axis and data always move as one.
  const [chartWindow, setChartWindow] = useState<{ fromMs: number; toMs: number } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const fetchRef = useRef(0);

  const connected = status === "connected";
  // features is only populated after hello-ok; older gateways lack the RPCs
  // entirely and get the friendly empty state below instead of failed calls.
  const capable = (features?.methods ?? []).includes("system.resources.status");

  const doFetchHistory = useCallback(() => {
    if (!connected || !capable) return;
    const toMs = Date.now();
    const fromMs = toMs - range.ms;
    const id = ++fetchRef.current;
    void Promise.all([
      gw.request("system.resources.history", { fromMs, resolution: range.resolution }),
      gw.request("system.resources.events", { fromMs }),
    ]).then(
      ([historyRes, eventsRes]) => {
        if (id !== fetchRef.current) return;
        if (historyRes.ok && historyRes.payload) {
          setSamples((historyRes.payload as { samples?: HistorySample[] }).samples ?? []);
          setChartWindow({ fromMs, toMs });
          setHistoryError(null);
        } else {
          setHistoryError(historyRes.error?.message ?? "system.resources.history failed");
        }
        // Events are annotation garnish -- a failure must not blank the page.
        if (eventsRes.ok && eventsRes.payload) {
          setEvents((eventsRes.payload as { events?: ResourceEventRow[] }).events ?? []);
        }
      },
      (err) => {
        if (id !== fetchRef.current) return;
        setHistoryError(err instanceof Error ? err.message : String(err));
      },
    );
  }, [gw, connected, capable, range]);

  // Initial load + refetch on range change or reconnect; 60s refresh while
  // the tab is visible (the charts are rollups -- no need to chase the 10s
  // sampler here, the live strip above already does).
  useEffect(() => {
    doFetchHistory();
  }, [doFetchHistory]);
  useVisiblePolling(doFetchHistory, connected && capable, 60_000);

  // PageShell owns scrolling and this route is lazy, so native fragment timing
  // is not sufficient. Two frames also let a closing header popover finish its
  // focus restoration before the destination section receives focus.
  useEffect(() => {
    const rawId = location.hash.startsWith("#") ? location.hash.slice(1) : "";
    let id = "";
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return;
    }
    if (!RESOURCE_SECTION_IDS.has(id)) return;

    let secondFrame = 0;
    let highlightTimer = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        const target = document.getElementById(id);
        if (!target) return;
        const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
        target.focus({ preventScroll: true });
        setHighlightedSectionId(id);
        highlightTimer = window.setTimeout(() => {
          setHighlightedSectionId((current) => (current === id ? null : current));
        }, RESOURCE_SECTION_HIGHLIGHT_MS);
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame) window.cancelAnimationFrame(secondFrame);
      if (highlightTimer) window.clearTimeout(highlightTimer);
    };
  }, [location.hash, location.key, connected, capable, data?.available]);

  const snapshot = data?.snapshot ?? null;
  const browser = data?.browser ?? null;
  const managedBrowserSessions = browser?.sessions.filter((session) => session.owned) ?? [];
  const externalBrowserSessions = browser?.sessions.length
    ? browser.sessions.length - managedBrowserSessions.length
    : 0;
  const warmBrowserSessions = managedBrowserSessions.filter(
    (session) => session.ready && session.activeCalls === 0,
  ).length;
  const startingBrowserSessions = managedBrowserSessions.filter((session) => !session.ready).length;
  const browserProfiles = browser?.profiles ?? [];
  const attachedDirectBrowserCount = browserProfiles
    .filter((profile) => profile.transport === "cdp" && profile.activeCalls === 0)
    .reduce((total, profile) => total + profile.connectionCount, 0);
  const activeDirectBrowserCallCount = browserProfiles
    .filter((profile) => profile.transport === "cdp")
    .reduce((total, profile) => total + profile.activeCalls, 0);
  const activeChromeMcpCallCount =
    browserProfiles.length > 0
      ? browserProfiles
          .filter((profile) => profile.transport === "chrome-mcp")
          .reduce((total, profile) => total + profile.activeCalls, 0)
      : managedBrowserSessions.reduce((total, session) => total + session.activeCalls, 0);
  const agentBrowserUseLabel =
    [
      attachedDirectBrowserCount > 0 ? `${attachedDirectBrowserCount} attached` : null,
      warmBrowserSessions > 0 ? `${warmBrowserSessions} warm` : null,
      activeDirectBrowserCallCount > 0
        ? `${activeDirectBrowserCallCount} active now`
        : null,
      activeChromeMcpCallCount > 0 ? `${activeChromeMcpCallCount} in use` : null,
      startingBrowserSessions > 0 ? `${startingBrowserSessions} starting` : null,
    ]
      .filter(Boolean)
      .join(" · ") || "No agent activity";
  const managedBrowserTabCount =
    browserProfiles.length > 0 &&
    browserProfiles.every(
      (profile) => typeof profile.tabCount === "number" && Number.isFinite(profile.tabCount),
    )
      ? browserProfiles.reduce((total, profile) => total + (profile.tabCount ?? 0), 0)
      : null;
  const managedBrowserProcessCount = browser?.processes.count ?? null;
  const managedBrowserRunning =
    browserProfiles.some((profile) => profile.state === "running") ||
    (browser?.profiles === undefined && managedBrowserSessions.some((session) => session.ready));
  const managedBrowserStarting =
    browserProfiles.some((profile) => profile.state === "starting") ||
    (browser?.profiles === undefined && managedBrowserSessions.some((session) => !session.ready));
  const managedBrowserState =
    managedBrowserRunning
      ? "Running"
      : managedBrowserStarting
        ? "Starting"
        : managedBrowserProcessCount === null
          ? "Unknown"
          : managedBrowserProcessCount > 0
            ? "Processes present"
            : "Not running";
  const managedBrowserStatusLabel = !browser
    ? "unknown"
    : managedBrowserRunning
      ? [
          "running",
          managedBrowserTabCount === null ? null : browserTabLabel(managedBrowserTabCount),
          browser.processes.count === null
            ? "processes not measured"
            : browserProcessLabel(browser.processes.count),
        ]
          .filter(Boolean)
          .join(" · ")
      : managedBrowserStarting
        ? [
            "starting",
            managedBrowserTabCount === null ? null : browserTabLabel(managedBrowserTabCount),
            browser.processes.count === null
              ? "processes not measured"
              : browser.processes.count > 0
                ? browserProcessLabel(browser.processes.count)
                : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : browser.processes.count === null
          ? "unavailable"
          : browser.processes.count === 0
            ? "not running"
            : `${browserProcessLabel(browser.processes.count)} present`;
  const recentBrowserReleases = [...(browser?.recentReleases ?? [])]
    .sort((left, right) => right.atMs - left.atMs)
    .slice(0, 3);
  const governor = data?.governor ?? null;
  const execReservations = data?.execReservations ?? null;
  const stale =
    !!data &&
    (data.stale ||
      (snapshot !== null && isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now())));

  // Memory limit for the threshold bands: latest recorded limit, falling back
  // to the live snapshot. Bands are skipped entirely when unlimited.
  const memLimit =
    [...samples].reverse().find((s) => s.memLimitBytes !== null)?.memLimitBytes ??
    snapshot?.memory.limitBytes ??
    null;

  const fmtTick = makeTimeTickFormatter(range.ms);
  // Pin both X axes to the fetched window (fall back to the data extent only
  // before the first history response lands).
  const xDomain = chartWindow
    ? ([chartWindow.fromMs, chartWindow.toMs] as [number, number])
    : (["dataMin", "dataMax"] as ["dataMin", "dataMax"]);
  const xTicks = chartWindow
    ? makeWindowTicks(chartWindow.fromMs, chartWindow.toMs)
    : undefined;
  const hasMemSeries = samples.some((s) => s.memUsedBytes !== null);
  const hasCpuSeries = samples.some((s) => s.cpuPercent !== null);

  // ---- non-happy paths -----------------------------------------------------

  if (connected && features && !capable) {
    return (
      <PageShell maxWidth="full">
        <div className="space-y-6">
          <PageHeader
            icon={Cpu}
            title="Resources"
            description="CPU, memory, and pressure for this instance."
          />
          <div className="rounded-lg border border-border bg-card px-4 py-6 text-center">
            <p className="text-sm font-medium text-foreground">
              Resource monitoring isn't available on this gateway.
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              The connected gateway predates the resource monitor. Update the gateway to see live
              CPU, memory, and pressure data here.
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  // The gateway is capable but the monitor reports itself unavailable
  // (resources.enabled=false, or the sampler never produced a snapshot).
  // Without this branch the page would sit on "Waiting for the first resource
  // sample…" forever — a misleading loading state for a real configuration.
  if (connected && capable && data && !data.available) {
    return (
      <PageShell maxWidth="full">
        <div className="space-y-6">
          <PageHeader
            icon={Cpu}
            title="Resources"
            description="CPU, memory, and pressure for this instance."
          />
          <div className="rounded-lg border border-border bg-card px-4 py-6 text-center">
            <p className="text-sm font-medium text-foreground">
              Resource monitoring is turned off on this gateway.
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              The gateway supports monitoring but is not currently sampling — it is disabled in the
              gateway configuration, or the monitor stopped after repeated errors. History from
              earlier sessions may still be available below once sampling resumes.
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  // ---- happy path ----------------------------------------------------------

  return (
    <PageShell maxWidth="full">
      <div className="space-y-6">
        <PageHeader
          icon={Cpu}
          title="Resources"
          description="CPU, memory, and pressure for this instance — sampled every 10 seconds, whole-container scope."
          actions={
            snapshot ? (
              <StatusPill
                tone={stale ? "unknown" : pressureTone(snapshot.state)}
                label={stale ? "stale" : snapshot.state}
              />
            ) : undefined
          }
        />

        {governor?.enabled && governor.posture !== "normal" ? (
          <div
            role="status"
            className={`rounded-lg border px-4 py-3 text-sm ${
              governor.posture === "halt" || governor.posture === "shed"
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : "border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.1)] text-[hsl(var(--status-warn))]"
            }`}
          >
            <span className="font-medium">Workload protection: {governor.posture}.</span>{" "}
            {governor.mode === "dark"
              ? "Easy is observing these restrictions without enforcing them."
              : governor.restrictions.join(" ") || "Background work is being reduced until pressure clears."}
          </div>
        ) : null}

        {/* Live snapshot strip */}
        {snapshot ? (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <Metric
              label="Memory"
              value={
                snapshot.memory.limitBytes
                  ? `${formatBytes(snapshot.memory.workingSetBytes)} / ${formatBytes(snapshot.memory.limitBytes)}`
                  : `${formatBytes(snapshot.memory.workingSetBytes)}`
              }
              sub={
                snapshot.memory.fraction !== null
                  ? `${Math.round(snapshot.memory.fraction * 100)}% of limit`
                  : "no limit"
              }
              href="/manage/system#memory"
            />
            <Metric
              label="CPU"
              value={snapshot.cpu.percent === null ? "–" : `${Math.round(snapshot.cpu.percent)}%`}
              sub={
                snapshot.cpu.cpuLimit !== null ? `of ${snapshot.cpu.cpuLimit} cores` : undefined
              }
              href="/manage/system#cpu"
            />
            <Metric
              label="Commands"
              value={`${snapshot.activity.activeTasks} active`}
              sub={
                execReservations && execReservations.reservationCount > 0
                  ? `${snapshot.activity.queuedTasks} queued · ${formatBytes(execReservations.activeReservedBytes)} protected`
                  : `${snapshot.activity.queuedTasks} queued`
              }
              href="/manage/active-agents/by-project?scope=all"
              ariaLabel={`Open commands: ${snapshot.activity.activeTasks} active, ${snapshot.activity.queuedTasks} queued`}
            />
            <Metric
              label="Scope"
              value={snapshot.cgroupMode === "none" ? "Process (dev)" : "Container"}
              sub={
                snapshot.projectedMsToLimit !== null
                  ? `~${Math.max(1, Math.round(snapshot.projectedMsToLimit / 60_000))}m to limit`
                  : undefined
              }
            />
          </div>
        ) : (
          <div className="rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
            {connected
              ? "Waiting for the first resource sample…"
              : "Connecting to the gateway…"}
          </div>
        )}

        {/* Range picker */}
        <div className="flex gap-1.5">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              onClick={() => setRangeKey(r.key)}
              className={`px-3 py-1 text-xs font-medium rounded-full transition-colors ${
                rangeKey === r.key
                  ? "bg-foreground text-background"
                  : "bg-muted text-muted-foreground hover:text-foreground"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>

        {/* Memory chart */}
        <section
          id="memory"
          aria-labelledby="memory-heading"
          tabIndex={-1}
          className={resourceSectionClassName("memory", highlightedSectionId)}
        >
          <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
            <h2 id="memory-heading" className="text-sm font-semibold text-foreground">Memory (working set)</h2>
            {snapshot &&
            (snapshot.memory.anonBytes !== undefined ||
              snapshot.memory.fileBytes !== undefined ||
              snapshot.recentPressurePeak) ? (
              <div className="text-right text-[11px] text-muted-foreground tabular-nums">
                {snapshot.memory.anonBytes !== undefined || snapshot.memory.fileBytes !== undefined ? (
                  <div>
                    {snapshot.memory.anonBytes !== undefined && snapshot.memory.anonBytes !== null
                      ? `${formatBytes(snapshot.memory.anonBytes)} private process memory`
                      : "private process memory unknown"}
                    {" · "}
                    {snapshot.memory.fileBytes !== undefined && snapshot.memory.fileBytes !== null
                      ? `${formatBytes(snapshot.memory.fileBytes)} file cache`
                      : "file cache unknown"}
                  </div>
                ) : null}
                {snapshot.recentPressurePeak ? (
                  <div>
                    Recent {snapshot.recentPressurePeak.state} peak
                    {snapshot.recentPressurePeak.fraction !== null
                      ? ` at ${Math.round(snapshot.recentPressurePeak.fraction * 100)}%`
                      : ""}
                    {" · "}
                    {formatElapsed(snapshot.atMs - snapshot.recentPressurePeak.atMs)} ago
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="h-64">
            {historyError ? (
              <ChartEmpty>Failed to load history: {historyError}</ChartEmpty>
            ) : !hasMemSeries ? (
              <ChartEmpty>No history in this period yet</ChartEmpty>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={samples} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
                  <CartesianGrid stroke="hsl(var(--border))" strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="atMs"
                    type="number"
                    domain={xDomain}
                    ticks={xTicks}
                    tickFormatter={fmtTick}
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                  />
                  <YAxis
                    tickFormatter={(v: number) => formatBytes(v)}
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                    width={72}
                    domain={[0, memLimit ? Math.round(memLimit * 1.05) : "auto"]}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    labelFormatter={(ts) => tooltipLabel(Number(ts))}
                    formatter={(value) => [formatBytes(Number(value)), "Working set"]}
                  />
                  {/* Pressure threshold bands (75/85/92% of the limit) --
                      status colours doing a status job, skipped when unlimited. */}
                  {memLimit !== null && [
                    <ReferenceArea
                      key="band-elevated"
                      y1={memLimit * 0.75}
                      y2={memLimit * 0.85}
                      fill="hsl(var(--status-warn))"
                      fillOpacity={0.07}
                      stroke="none"
                    />,
                    <ReferenceArea
                      key="band-high"
                      y1={memLimit * 0.85}
                      y2={memLimit * 0.92}
                      fill="hsl(var(--status-warn))"
                      fillOpacity={0.14}
                      stroke="none"
                    />,
                    <ReferenceArea
                      key="band-critical"
                      y1={memLimit * 0.92}
                      y2={memLimit}
                      fill="hsl(var(--destructive))"
                      fillOpacity={0.1}
                      stroke="none"
                    />,
                    <ReferenceLine
                      key="limit-line"
                      y={memLimit}
                      stroke="hsl(var(--destructive))"
                      strokeDasharray="4 4"
                      label={{
                        value: `limit ${formatBytes(memLimit)}`,
                        position: "insideBottomRight",
                        fontSize: 10,
                        fill: "hsl(var(--muted-foreground))",
                      }}
                    />,
                  ]}
                  {eventLines(events)}
                  <Area
                    dataKey="memUsedBytes"
                    type="monotone"
                    stroke="hsl(var(--chart-2))"
                    strokeWidth={2}
                    fill="hsl(var(--chart-2) / 0.15)"
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        {/* CPU chart */}
        <section
          id="cpu"
          aria-labelledby="cpu-heading"
          tabIndex={-1}
          className={resourceSectionClassName("cpu", highlightedSectionId)}
        >
          <div className="flex items-center justify-between mb-4">
            <h2 id="cpu-heading" className="text-sm font-semibold text-foreground">CPU</h2>
            {/* Two series → legend so identity is never colour-alone. */}
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block w-2 h-2 rounded-full bg-[hsl(var(--chart-1))]"
                />
                usage
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block w-2 h-2 rounded-full bg-[hsl(var(--chart-4))]"
                />
                throttled
              </span>
            </div>
          </div>
          <div className="h-64">
            {historyError ? (
              <ChartEmpty>Failed to load history: {historyError}</ChartEmpty>
            ) : !hasCpuSeries ? (
              <ChartEmpty>No history in this period yet</ChartEmpty>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={samples} margin={{ top: 8, right: 8, bottom: 0, left: 8 }}>
                  <CartesianGrid stroke="hsl(var(--border))" strokeDasharray="3 3" vertical={false} />
                  <XAxis
                    dataKey="atMs"
                    type="number"
                    domain={xDomain}
                    ticks={xTicks}
                    tickFormatter={fmtTick}
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                  />
                  <YAxis
                    tickFormatter={(v: number) => `${v}%`}
                    tick={{ fontSize: 11 }}
                    stroke="hsl(var(--muted-foreground))"
                    width={48}
                    domain={[0, 100]}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    labelFormatter={(ts) => tooltipLabel(Number(ts))}
                    formatter={(value, name) => [
                      `${Math.round(Number(value))}%`,
                      name === "cpuPercent" ? "Usage" : "Throttled",
                    ]}
                  />
                  {eventLines(events)}
                  <Area
                    dataKey="cpuPercent"
                    type="monotone"
                    stroke="hsl(var(--chart-1))"
                    strokeWidth={2}
                    fill="hsl(var(--chart-1) / 0.15)"
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                  <Area
                    dataKey="cpuThrottledPercent"
                    type="monotone"
                    stroke="hsl(var(--chart-4))"
                    strokeWidth={2}
                    fill="hsl(var(--chart-4) / 0.15)"
                    dot={false}
                    connectNulls
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        {/* Disk (#138 Phase 5: live snapshot, display + alert only) */}
        <section
          id="disk"
          aria-labelledby="disk-heading"
          tabIndex={-1}
          className={resourceSectionClassName("disk", highlightedSectionId)}
        >
          <div className="flex items-center justify-between mb-4">
            <h2 id="disk-heading" className="text-sm font-semibold text-foreground">Disk</h2>
            {snapshot?.disk ? (
              <div className="flex items-center gap-2">
                {/* Disk samples every Nth tick; surface the lag once it is
                    clearly beyond the live sampling cadence. */}
                {snapshot.atMs - snapshot.disk.atMs > 90_000 ? (
                  <span className="text-[11px] text-muted-foreground">
                    sampled {Math.round((snapshot.atMs - snapshot.disk.atMs) / 60_000)}m ago
                  </span>
                ) : null}
                <StatusPill
                  tone={stale ? "unknown" : pressureTone(snapshot.disk.state)}
                  label={stale ? "stale" : snapshot.disk.state}
                />
              </div>
            ) : null}
          </div>
          {!snapshot?.disk || snapshot.disk.mounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {snapshot
                ? "Disk usage is currently unknown — the watched mounts are unreadable, or this gateway predates disk monitoring."
                : "No disk data available."}
            </p>
          ) : (
            <div className="space-y-4">
              <div className="space-y-3">
                {snapshot.disk.mounts.map((mount) => {
                  // The overall disk state IS the worst mount's state, so
                  // only that mount's bar carries the pressure tone — a
                  // healthy mount must not render red because a sibling
                  // filled up.
                  const isWorst = mount.fraction === snapshot.disk?.fraction;
                  const tone = isWorst ? pressureTone(snapshot.disk?.state ?? "ok") : "ok";
                  return (
                    <div key={mount.path}>
                      <div className="flex items-baseline justify-between text-sm">
                        <span className="text-foreground font-medium">{mount.label}</span>
                        <span className="text-muted-foreground tabular-nums">
                          {formatBytes(mount.freeBytes)} free of {formatBytes(mount.totalBytes)} ·{" "}
                          {Math.round(mount.fraction * 100)}% used
                        </span>
                      </div>
                      <div
                        className="mt-1 h-1.5 w-full rounded-full bg-muted overflow-hidden"
                        title={mount.path}
                      >
                        <div
                          className={`h-full rounded-full ${
                            tone === "bad"
                              ? "bg-destructive"
                              : tone === "warn"
                                ? "bg-[hsl(var(--status-warn))]"
                                : "bg-[hsl(var(--status-running))]"
                          }`}
                          style={{ width: `${Math.min(100, Math.round(mount.fraction * 100))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
              {snapshot.disk.attribution && snapshot.disk.attribution.length > 0 ? (
                <table className="w-full">
                  <thead>
                    <tr className="text-xs text-muted-foreground uppercase tracking-wider">
                      <th className="text-left pb-3 font-medium">What's using it</th>
                      <th className="text-right pb-3 font-medium">Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.disk.attribution.map((entry) => (
                      <tr key={entry.label} className="border-t border-border">
                        <td
                          className="py-2 text-sm text-foreground truncate max-w-[240px]"
                          title={entry.path}
                        >
                          {entry.label}
                        </td>
                        <td className="py-2 text-sm text-foreground tabular-nums text-right">
                          {formatBytes(entry.bytes)}
                          {entry.truncated ? "+" : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
            </div>
          )}
        </section>

        <section
          id="browser-processes"
          aria-labelledby="browser-processes-heading"
          tabIndex={-1}
          className={resourceSectionClassName("browser-processes", highlightedSectionId)}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 id="browser-processes-heading" className="text-sm font-semibold text-foreground">Browser processes</h2>
              <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted-foreground">
                Chrome can remain open between agent actions and splits one managed profile across
                several processes. Agent use shows a live automation attachment or work happening
                now; opening a viewer alone does not count. Easy counts only processes whose
                managed-profile ownership it can prove. Private memory excludes shared browser mappings.
              </p>
            </div>
            <StatusPill
              tone={managedBrowserRunning ? "ok" : "unknown"}
              label={managedBrowserStatusLabel}
            />
          </div>

          {!data ? (
            <p className="mt-5 text-sm text-muted-foreground">
              Waiting for managed-browser diagnostics…
            </p>
          ) : !browser ? (
            <p className="mt-5 text-sm text-muted-foreground">
              Managed-browser diagnostics are unavailable on this gateway. Update it to see warm
              sessions, ownership-proved process totals, and recent automatic releases.
            </p>
          ) : (
            <div className="mt-5 space-y-5">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-lg bg-muted/45 px-3 py-2.5">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Managed Chrome
                  </div>
                  <div className="mt-0.5 text-sm font-medium text-foreground">
                    {managedBrowserState}
                  </div>
                </div>
                <div className="rounded-lg bg-muted/45 px-3 py-2.5">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Agent browser use
                  </div>
                  <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                    {agentBrowserUseLabel}
                  </div>
                </div>
                <div className="rounded-lg bg-muted/45 px-3 py-2.5">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Owned processes
                  </div>
                  <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                    {browser.processes.count === null ? "Not measured" : browser.processes.count}
                  </div>
                </div>
                <div className="rounded-lg bg-muted/45 px-3 py-2.5">
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Private memory
                  </div>
                  <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                    {browser.processes.privateBytes === null
                      ? "Not measured"
                      : formatBytes(browser.processes.privateBytes)}
                  </div>
                  {browser.processes.count !== null &&
                  browser.processes.measuredCount < browser.processes.count ? (
                    <div className="mt-0.5 text-[10px] text-muted-foreground">
                      {browser.processes.measuredCount} of {browser.processes.count} measured
                    </div>
                  ) : null}
                </div>
              </div>

              {browserProfiles.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <caption className="sr-only">Managed browser profiles</caption>
                    <thead>
                      <tr className="text-xs uppercase tracking-wider text-muted-foreground">
                        <th className="pb-3 text-left font-medium">Profile</th>
                        <th className="pb-3 text-left font-medium">State</th>
                        <th className="pb-3 text-left font-medium">Tabs</th>
                        <th className="pb-3 text-left font-medium">Agent use</th>
                        <th className="pb-3 text-right font-medium">Idle</th>
                        <th className="pb-3 text-right font-medium">Processes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {browserProfiles.map((profile) => (
                        <tr
                          key={`${profile.transport}:${profile.profile}`}
                          className="border-t border-border"
                        >
                          <td className="max-w-[260px] truncate py-2 text-sm font-medium text-foreground">
                            {profile.profile}
                          </td>
                          <td className="py-2 text-sm">
                            <StatusPill
                              tone={profile.state === "running" ? "ok" : "unknown"}
                              label={profile.state}
                            />
                          </td>
                          <td className="py-2 text-sm tabular-nums text-muted-foreground">
                            {typeof profile.tabCount === "number"
                              ? browserTabLabel(profile.tabCount)
                              : "Not measured"}
                          </td>
                          <td className="py-2 text-sm text-muted-foreground">
                            {browserProfileAgentUseLabel(profile)}
                          </td>
                          <td className="py-2 text-right text-sm tabular-nums text-muted-foreground">
                            {profile.idleMs === null ? "—" : formatElapsed(profile.idleMs)}
                          </td>
                          <td className="py-2 text-right text-sm tabular-nums text-muted-foreground">
                            {profile.processCount ?? "Not measured"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : managedBrowserSessions.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-sm text-muted-foreground">
                  {managedBrowserProcessCount !== null && managedBrowserProcessCount > 0
                    ? "Managed Chrome processes are present, but Easy could not match them to a running profile."
                    : managedBrowserProcessCount === 0
                      ? "No managed Chrome process is running."
                      : "Easy could not inspect the managed Chrome process state."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <caption className="sr-only">Warm managed browser sessions</caption>
                    <thead>
                      <tr className="text-xs uppercase tracking-wider text-muted-foreground">
                        <th className="pb-3 text-left font-medium">Profile</th>
                        <th className="pb-3 text-left font-medium">State</th>
                        <th className="pb-3 text-left font-medium">Transport PID</th>
                        <th className="pb-3 text-right font-medium">Idle</th>
                      </tr>
                    </thead>
                    <tbody>
                      {managedBrowserSessions.map((session) => {
                        const state = browserSessionState(session);
                        return (
                          <tr
                            key={`${session.profile}:${session.transportPid ?? "starting"}`}
                            className="border-t border-border"
                          >
                            <td className="max-w-[260px] truncate py-2 text-sm font-medium text-foreground">
                              {session.profile}
                            </td>
                            <td className="py-2 text-sm">
                              <StatusPill tone={state.tone} label={state.label} />
                            </td>
                            <td className="py-2 text-sm tabular-nums text-muted-foreground">
                              {session.transportPid ?? "—"}
                            </td>
                            <td className="py-2 text-right text-sm tabular-nums text-muted-foreground">
                              {formatElapsed(session.idleMs)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {externalBrowserSessions > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {externalBrowserSessions} externally managed browser
                  {externalBrowserSessions === 1 ? " session is" : " sessions are"} visible but
                  excluded because Easy cannot prove process ownership.
                </p>
              ) : null}

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Recent automatic releases
                </h3>
                {recentBrowserReleases.length === 0 ? (
                  <p className="mt-2 text-sm text-muted-foreground">
                    No automatic browser release is recorded in this gateway process.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                    {recentBrowserReleases.map((release) => (
                      <li
                        key={`${release.atMs}:${release.profile}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 px-3 py-2 text-sm"
                      >
                        <span className="min-w-0 text-foreground">
                          <span className="font-medium">{release.profile}</span>
                          <span className="text-muted-foreground">
                            {" · "}
                            {release.tier === 2 ? "released under pressure" : "released after idle"}
                            {" · pages closed, sign-in kept"}
                          </span>
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {snapshot
                            ? `${formatElapsed(snapshot.atMs - release.atMs)} ago`
                            : new Date(release.atMs).toLocaleString()}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Top processes (live snapshot, display-only in v1) */}
        <section
          id="top-processes"
          aria-labelledby="top-processes-heading"
          tabIndex={-1}
          className={resourceSectionClassName("top-processes", highlightedSectionId)}
        >
          <h2 id="top-processes-heading" className="text-sm font-semibold text-foreground">Top processes</h2>
          <p className="mt-1 mb-4 text-xs text-muted-foreground">
            Largest resident-memory processes in the latest sample. Chrome's ownership-proved managed
            total is shown above because this list is intentionally limited to the eight heaviest processes.
          </p>

          {snapshot?.gateway ? (
            <div className="mb-5 rounded-lg border border-border bg-muted/25 p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold text-foreground">Easy's own process</h3>
                  <p className="mt-0.5 max-w-3xl text-[11px] leading-relaxed text-muted-foreground">
                    Resident memory includes code and runtime reservation, so a high RSS is not by
                    itself evidence of a leak. Live JS shows the objects the app is actively retaining.
                  </p>
                </div>
                <span className="text-sm font-medium tabular-nums text-foreground">
                  {formatBytes(snapshot.gateway.rssBytes)} resident
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Live JS</div>
                  <div className="text-xs tabular-nums text-foreground">
                    {formatBytes(snapshot.gateway.heapUsedBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted-foreground">JS heap held</div>
                  <div className="text-xs tabular-nums text-foreground">
                    {formatBytes(snapshot.gateway.heapTotalBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted-foreground">External data</div>
                  <div className="text-xs tabular-nums text-foreground">
                    {formatBytes(snapshot.gateway.externalBytes)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Uptime</div>
                  <div className="text-xs tabular-nums text-foreground">
                    {formatElapsed(snapshot.gateway.uptimeSeconds * 1000)}
                  </div>
                </div>
              </div>
            </div>
          ) : null}

          {execReservations && execReservations.reservationCount > 0 ? (
            <div className="mb-4 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
              {execReservations.reservationCount} active command reservation
              {execReservations.reservationCount === 1 ? " protects" : "s protect"}{" "}
              <span className="font-medium text-foreground tabular-nums">
                {formatBytes(execReservations.activeReservedBytes)}
              </span>{" "}
              while those commands start or run.
            </div>
          ) : null}

          {!snapshot || snapshot.topProcesses.length === 0 ? (
            <p className="text-sm text-muted-foreground">No process data available.</p>
          ) : (
            <table className="w-full">
              <thead>
                <tr className="text-xs text-muted-foreground uppercase tracking-wider">
                  <th className="text-left pb-3 font-medium">Process</th>
                  <th className="text-left pb-3 font-medium">PID</th>
                  <th className="text-right pb-3 font-medium">Memory (RSS)</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.topProcesses.map((proc) => (
                  <tr key={proc.pid} className="border-t border-border">
                    <td className="max-w-[320px] py-2 text-sm text-foreground">
                      <div className="truncate">{displayProcessName(proc.name)}</div>
                      {proc.owner ? (
                        <div className="text-[11px] text-muted-foreground">Managed command</div>
                      ) : null}
                    </td>
                    <td className="py-2 text-sm text-muted-foreground tabular-nums">{proc.pid}</td>
                    <td className="py-2 text-sm text-foreground tabular-nums text-right">
                      {formatBytes(proc.rssBytes)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </PageShell>
  );
}
