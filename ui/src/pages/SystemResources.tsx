import { useCallback, useEffect, useRef, useState } from "react";
import { Cpu } from "lucide-react";
import { Link } from "react-router-dom";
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
      aria-label={ariaLabel ?? `Open ${label.toLowerCase()}`}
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
      <span className={`inline-block w-1.5 h-1.5 rounded-full ${s.dot}`} />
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
    .filter((e) => e.kind === "pressure" || e.kind === "boot" || e.kind === "disk-pressure")
    .map((e) => {
      const to = String((e.detail as { to?: unknown } | null)?.to ?? "");
      const label = e.kind === "boot" ? "boot" : e.kind === "disk-pressure" ? `disk ${to}` : to;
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

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const SYSTEM_ASSIST_DEF = defineAssist({
  id: "manage-system",
  title: "Resources",
  coverage: {
    level: "partial",
    notes:
      "The agent reads the same live snapshot through its status tool (memory, CPU, pressure, top " +
      "processes, a recommendation) but the history graphs and event timeline are page-only. Nothing " +
      "here is configurable; monitoring runs by itself.",
  },
  summary:
    "The Resources page: the machine's live resource monitor. Memory used against the machine's limit, " +
    "CPU, a pressure state (ok / elevated / high / critical), history graphs with pressure and restart " +
    "markers, the processes using the most memory, and disk usage on the watched mounts with a " +
    "breakdown of what is taking the space. The same pressure state colours the gauge chip " +
    "in the top bar on every page.",
  context:
    "The `ui-system` skill is the page layer. For a live reading or a recommendation while the operator " +
    "is elsewhere, the `oc_resource_status` tool returns the same snapshot the header strip shows.",
  skills: ["ui-system"],
  panel: {
    title: "Resources",
    placeholder: "Ask about your machine's load…",
  },
});

export default function SystemResources() {
  useAssistDefinition(SYSTEM_ASSIST_DEF, "page");
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const features = useFeatures();
  const { data } = useSystemResources();

  const [rangeKey, setRangeKey] = useState<RangeKey>("1h");
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[0];

  const [samples, setSamples] = useState<HistorySample[]>([]);
  const [events, setEvents] = useState<ResourceEventRow[]>([]);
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

  const snapshot = data?.snapshot ?? null;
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
            />
            <Metric
              label="CPU"
              value={snapshot.cpu.percent === null ? "–" : `${Math.round(snapshot.cpu.percent)}%`}
              sub={
                snapshot.cpu.cpuLimit !== null ? `of ${snapshot.cpu.cpuLimit} cores` : undefined
              }
            />
            <Metric
              label="Commands"
              value={`${snapshot.activity.activeTasks} active`}
              sub={`${snapshot.activity.queuedTasks} queued`}
              href="/manage/active-agents/by-project"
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
        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <h2 className="text-sm font-semibold text-card-foreground mb-4">Memory (working set)</h2>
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
        </div>

        {/* CPU chart */}
        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-card-foreground">CPU</h2>
            {/* Two series → legend so identity is never colour-alone. */}
            <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2 h-2 rounded-full bg-[hsl(var(--chart-1))]" />
                usage
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2 h-2 rounded-full bg-[hsl(var(--chart-4))]" />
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
        </div>

        {/* Disk (#138 Phase 5: live snapshot, display + alert only) */}
        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-sm font-semibold text-card-foreground">Disk</h2>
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
        </div>

        {/* Top processes (live snapshot, display-only in v1) */}
        <div className="bg-card rounded-lg border border-border shadow-sm p-5">
          <h2 className="text-sm font-semibold text-card-foreground mb-4">Top processes</h2>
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
                    <td className="py-2 text-sm text-foreground truncate max-w-[240px]">
                      {displayProcessName(proc.name)}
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
        </div>
      </div>
    </PageShell>
  );
}
