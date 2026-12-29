import { useCallback, useEffect, useRef, useState } from "react";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import {
  Cpu,
  Globe,
  ChevronDown,
  HardDrive,
  Info,
  Layers,
  ListOrdered,
  MemoryStick,
  type LucideIcon,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router-dom";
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
// Aliased: `Tooltip` is already recharts' chart tooltip in this file.
import {
  Tooltip as HoverTooltip,
  TooltipContent as HoverTooltipContent,
  TooltipTrigger as HoverTooltipTrigger,
} from "@/components/ui/tooltip";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useFeatures, useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";
import { useAgentList, useSystemResources } from "@/monitors/hooks";
import { formatBytes } from "@/lib/bytes";
import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import { requestStorageCleanup } from "@/gateway/storageCleanupApi";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import {
  diskCategoryColorIndex,
  diskCategoryName,
  diskMountBreakdowns,
  diskMountName,
  isStale,
  pressureTone,
  type BrowserResourceStatus,
  type DiskMountBreakdown,
  type DiskUsageChild,
  residualNameForMount,
  type PressureState,
} from "@/monitors/system-resources";
import { Notice, NoticeText } from "@/components/ui/notice";
import { SubSection } from "@/components/system-resources/SubSection";
import { QueuesCard } from "@/components/system-queues/QueuesCard";
import { useSystemQueues } from "@/monitors/useSystemQueues";

/**
 * /admin/resources — the resource monitor page (#138 phase 1).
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
      className="rounded-lg bg-card shadow-surface px-3 py-2.5 transition-shadow hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {content}
    </Link>
  ) : (
    <div className="rounded-lg bg-card shadow-surface px-3 py-2.5">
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
      text: "text-[hsl(var(--tone-warning-fg))]",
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

/**
 * Both charts share one Y-axis width, so their plot areas start at the same x
 * and the two read as one stack.
 *
 * It is wider than the section title's 48px offset on purpose: at exactly 48
 * a "4.20 GB" tick wrapped onto two lines. The band now holds the widest
 * label this page produces (a three-digit gigabyte reading) on one line, and
 * the axis line sits just right of the title rather than under it.
 */
const CHART_Y_AXIS_WIDTH = 64;
const CHART_MARGIN = { top: 8, right: 8, bottom: 0, left: 0 } as const;

/** Dim the plotted series while a new range is in flight, so the old data is
 *  visibly stale instead of silently standing in for the new window. The
 *  outgoing series stays mounted, so nothing collapses or jumps. */
function chartBodyClassName(loading: boolean): string {
  return [
    "h-64 transition-opacity duration-150 motion-reduce:transition-none",
    loading ? "opacity-40" : "opacity-100",
  ].join(" ");
}

const TOOLTIP_STYLE = {
  backgroundColor: "hsl(var(--card))",
  border: "none",
  borderRadius: "14px",
  boxShadow: "var(--shadow-floating)",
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

/**
 * Section header: the page-header vocabulary (icon tile, title, description)
 * one step down, so every section on this page announces itself the way the
 * rest of the site does instead of a bare 13px bold line.
 */
function SectionHeader({
  id,
  icon: Icon,
  title,
  description,
  actions,
}: {
  id: string;
  icon: LucideIcon;
  title: string;
  description: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-col gap-3 md:flex-row md:flex-wrap md:items-start">
      <div className="flex min-w-0 flex-1 items-start gap-3 md:basis-96">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent">
          <Icon className="h-[18px] w-[18px] text-brand-icon" strokeWidth={2} aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 id={id} className="text-lg font-semibold leading-tight text-foreground">
            {title}
          </h2>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
      </div>
      {actions ? (
        <div className="flex flex-wrap items-center gap-2 md:ml-auto md:mt-1">{actions}</div>
      ) : null}
    </div>
  );
}

/**
 * Detail that would otherwise be a paragraph of small print. Sits to the left
 * of the sentence it qualifies, and is keyboard focusable so the note is not
 * hover-only.
 */
function InfoHint({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <HoverTooltip delayDuration={0}>
      <HoverTooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="shrink-0 rounded-full text-muted-foreground/70 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Info className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </HoverTooltipTrigger>
      <HoverTooltipContent side="top" arrow className="max-w-[280px]">
        <p className="text-xs font-normal leading-relaxed text-muted-foreground">{children}</p>
      </HoverTooltipContent>
    </HoverTooltip>
  );
}

/** One card treatment for every inset panel on this page. */
const PANEL_CLASS = "rounded-lg bg-muted/45 px-3 py-2.5";

/**
 * Section bodies line up with their section title, not with the icon tile:
 * 36px tile + 12px gap = pl-12. Dropped below `sm` where the extra indent
 * would cost more width than the alignment is worth.
 *
 * The memory and CPU charts deliberately opt out and stay full width: their
 * own Y axis already forms a strong left edge, and indenting the plot area
 * costs horizontal resolution in the series without buying alignment.
 */
const SECTION_BODY_CLASS = "mt-6 sm:pl-12";

// ---------------------------------------------------------------------------
// Disk storage bar
// ---------------------------------------------------------------------------

/** One hue per segment, distinct at 12px and in both themes. Free space is
 *  never in here: it is the empty track, or destructive when nearly full. */
const STORAGE_PALETTE = [
  "hsl(var(--brand-500))",
  "hsl(var(--status-running))",
  "hsl(var(--status-active))",
  "hsl(var(--status-done))",
  "hsl(var(--status-info))",
  "hsl(var(--accent-orange))",
  "hsl(var(--brand-400))",
] as const;
const STORAGE_SYSTEM_COLOR = "hsl(var(--muted-foreground) / 0.55)";
/** Below this the segment is a sliver: it stays in the bar (the total must
 *  stay honest) but its inline label is dropped in favour of the legend. */
const STORAGE_LABEL_MIN_PERCENT = 9;

interface StorageSegment {
  key: string;
  name: string;
  bytes: number;
  percent: number;
  color: string;
  truncated: boolean;
  /** Sized-forever-unknown: shown by name, never as a number. */
  unreadable?: boolean;
  /** Largest contributors inside this category, revealed on demand. */
  children?: DiskUsageChild[];
  /** Extra line in the hover tooltip, when the segment needs explaining. */
  description?: string;
}

function storageSegments(breakdown: DiskMountBreakdown): StorageSegment[] {
  const { mount, entries, unattributedBytes, scanTruncated } = breakdown;
  const total = Math.max(1, mount.totalBytes);
  const segments: StorageSegment[] = [];
  // The residual: used space no category claimed. Named for what it IS -- the
  // remainder -- rather than for what we guess is in it, because that guess
  // changes per deployment. On bare metal it really is the operating system;
  // on a tenant the OS is on a separate throwaway overlay and this is sandbox
  // homes we may not read plus workspace the scan could not finish. Naming it
  // "System"/"Operating System" sent an agent off measuring /usr and /app on
  // the wrong filesystem entirely. It is computed, not measured, so it is only
  // as honest as the categories are complete. Leads the bar because it is the
  // floor the categories stack on.
  if (unattributedBytes > 0) {
    segments.push({
      key: "__system__",
      name: residualNameForMount(mount),
      bytes: unattributedBytes,
      percent: (unattributedBytes / total) * 100,
      color: STORAGE_SYSTEM_COLOR,
      truncated: false,
      description: scanTruncated
        ? "Everything the categories below do not account for, including files Arc could not identify. One category hit its scan limit, so some of this belongs to it."
        : mount.sharesRootFilesystem === true
          ? "The operating system, and anything else on this disk outside Arc's own folders. Files Arc cannot identify are counted here too, so this is not all system files."
          : "Everything the categories below do not account for, including files Arc could not identify. The operating system is on a different disk, so it is not in here.",
    });
  }
  for (const entry of entries) {
    // Nothing with no size earns a row -- except a folder we are not permitted
    // to read, which is a real grower reporting zero because it can never be
    // measured (sandbox homes are root-owned and per-principal private).
    // Dropping that one silently returns its bytes to System, where they read
    // as the machine's own files. A merely truncated zero is just an unlucky
    // scan and stays hidden until it has a size to show.
    if (entry.bytes <= 0 && !entry.unreadable) continue;
    segments.push({
      key: entry.label,
      name: diskCategoryName(entry.label),
      bytes: entry.bytes,
      percent: (entry.bytes / total) * 100,
      color: STORAGE_PALETTE[diskCategoryColorIndex(entry.label, STORAGE_PALETTE.length)],
      truncated: entry.truncated,
      unreadable: entry.unreadable === true,
      ...(entry.children?.length ? { children: entry.children } : {}),
      description: entry.unreadable
        ? "Arc is not permitted to read this folder, so its size is counted in the leftover segment instead."
        : entry.truncated
          ? "The scan hit its limit here, so the real size is larger."
          : undefined,
    });
  }
  return segments;
}

/** Hover/focus detail for one slice of the bar. The trigger stays a plain
 *  block so the flex sizing that draws the bar is unaffected. */
function StorageSegmentTooltip({
  name,
  detail,
  description,
  children,
}: {
  name: string;
  detail: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    // Zero delay: the bar is one continuous control, so the detail must track
    // the pointer as it crosses segments rather than re-arming a hover timer.
    <HoverTooltip delayDuration={0}>
      <HoverTooltipTrigger asChild>{children}</HoverTooltipTrigger>
      <HoverTooltipContent side="top" arrow className="max-w-[220px]">
        <div className="text-xs font-medium text-foreground">{name}</div>
        <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">{detail}</div>
        {description ? (
          <div className="mt-1 text-[11px] leading-snug text-muted-foreground">{description}</div>
        ) : null}
      </HoverTooltipContent>
    </HoverTooltip>
  );
}

function StorageBar({
  breakdown,
  tone,
}: {
  breakdown: DiskMountBreakdown;
  tone: StatusToneKey;
}) {
  const segments = storageSegments(breakdown);
  const { mount } = breakdown;
  const freePercent = Math.max(0, (mount.freeBytes / Math.max(1, mount.totalBytes)) * 100);
  // Free space turns red only when the mount itself is in a bad state, which
  // is the operator's cue that the empty part of the bar is the problem.
  const freeColor =
    tone === "bad"
      ? "hsl(var(--destructive) / 0.22)"
      : tone === "warn"
        ? "hsl(var(--status-warn) / 0.22)"
        : "hsl(var(--muted))";

  return (
    <div
      className="flex h-12 w-full overflow-hidden rounded-xl bg-muted"
      role="img"
      aria-label={`${diskMountName(mount.label)}: ${segments
        .map((segment) => `${segment.name} ${formatBytes(segment.bytes)}`)
        .join(", ")}${segments.length ? ", " : ""}${formatBytes(mount.freeBytes)} free of ${formatBytes(mount.totalBytes)}`}
    >
      {segments
        .filter((segment) => segment.bytes > 0)
        .map((segment) => (
        <StorageSegmentTooltip
          key={segment.key}
          name={segment.name}
          detail={`${formatBytes(segment.bytes)}${segment.truncated ? "+" : ""} · ${
            segment.percent < 0.1 ? "<0.1" : segment.percent.toFixed(1)
          }% of this disk`}
          description={segment.description}
        >
          {/* min-w keeps a real-but-tiny category visible, and hoverable,
              instead of rounding it out of the bar entirely. */}
          <div
            className="flex min-w-[3px] cursor-default items-center justify-center overflow-hidden px-1 transition-[filter] hover:brightness-110 motion-reduce:transition-none"
            style={{ width: `${segment.percent}%`, backgroundColor: segment.color }}
          >
            {segment.percent >= STORAGE_LABEL_MIN_PERCENT ? (
              <span className="truncate text-[11px] font-medium text-white/95 drop-shadow-sm">
                {segment.name}
              </span>
            ) : null}
          </div>
        </StorageSegmentTooltip>
      ))}
      <StorageSegmentTooltip
        name="Free"
        detail={`${formatBytes(mount.freeBytes)} · ${
          freePercent < 0.1 ? "<0.1" : freePercent.toFixed(1)
        }% of this disk`}
        description={tone === "bad" ? "This disk is nearly full." : undefined}
      >
        <div
          className="min-w-0 flex-1 cursor-default"
          style={{ backgroundColor: freeColor }}
        >
          {freePercent >= STORAGE_LABEL_MIN_PERCENT ? (
            <span
              className={`flex h-full items-center justify-center truncate px-1 text-[11px] font-medium ${
                tone === "bad" ? "text-destructive" : "text-muted-foreground"
              }`}
            >
              Free
            </span>
          ) : null}
        </div>
      </StorageSegmentTooltip>
    </div>
  );
}

/** Legend below the bar. It carries every segment's exact size, so a sliver
 *  too small to label inline is still fully readable, and it wraps rather
 *  than truncating a long category list. */
function StorageLegend({ breakdown }: { breakdown: DiskMountBreakdown }) {
  const segments = storageSegments(breakdown);
  const [expanded, setExpanded] = useState<string | null>(null);
  if (segments.length === 0) return null;
  return (
    <div className="mt-5">
      <ul className="flex flex-wrap gap-x-6 gap-y-3">
        {segments.map((segment) => {
          const children = segment.children;
          const isOpen = expanded === segment.key;
          // "Workspace: 7.7 GB" is not actionable; "which workspace" is. The
          // detail is opt-in so the legend stays a legend.
          const row = (
            <>
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-[3px]"
                style={{ backgroundColor: segment.color }}
              />
              <span className="min-w-0 truncate text-muted-foreground">{segment.name}</span>
              <span className="shrink-0 font-medium tabular-nums text-foreground">
                {segment.unreadable ? (
                  <span className="font-normal italic text-muted-foreground">not measurable</span>
                ) : (
                  <>
                    {formatBytes(segment.bytes)}
                    {segment.truncated ? "+" : ""}
                  </>
                )}
              </span>
            </>
          );
          return (
            <li key={segment.key} className="flex min-w-0 flex-col">
              {children ? (
                <button
                  type="button"
                  onClick={() => setExpanded(isOpen ? null : segment.key)}
                  aria-expanded={isOpen}
                  className="flex min-w-0 items-center gap-1.5 rounded text-xs hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[hsl(var(--brand-icon))]"
                >
                  {row}
                  <ChevronDown
                    aria-hidden="true"
                    className={`h-3 w-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none ${isOpen ? "rotate-180" : ""}`}
                  />
                </button>
              ) : (
                <span className="flex min-w-0 items-center gap-1.5 text-xs">{row}</span>
              )}
            </li>
          );
        })}
      </ul>
      {/* What fills a category opens under the whole legend, its edge in the category's colour: inside the category
          its longer names made it wider and pushed the next ones aside. */}
      {segments.map((segment) =>
        segment.children ? (
          <ExpandingBody key={segment.key} open={expanded === segment.key}>
            <ul
              aria-label={segment.name}
              className="mt-3 space-y-1.5 border-l-2 pl-3"
              style={{ borderColor: segment.color }}
            >
              {segment.children.map((child) => (
                <li key={child.name} className="flex min-w-0 items-center gap-2 text-[11px]">
                  <span className="min-w-0 truncate text-muted-foreground">{child.name}</span>
                  <span className="shrink-0 tabular-nums text-foreground">
                    {formatBytes(child.bytes)}
                    {child.truncated ? "+" : ""}
                  </span>
                </li>
              ))}
            </ul>
          </ExpandingBody>
        ) : null,
      )}
    </div>
  );
}

/**
 * Hands the cleanup to the operator's agent rather than doing it here. The
 * page has no delete control and should not grow one: what is safe to reclaim
 * is a judgement with the operator's own files on the other side of it, so it
 * belongs in a chat they can read and interrupt, working to the
 * `storage-cleanup` skill's allowlist.
 *
 * It runs in the side panel, beside the numbers that prompted it, rather than
 * in the main chat. Sending it somewhere the operator is not looking is the
 * same mistake as doing it silently: they cannot supervise a deletion they
 * never saw start.
 */
function StorageCleanupPanel() {
  const gw = useGateway();
  const assist = useSiteAssist();
  const agents = useAgentList();
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  // Site assist always talks to the main agent, falling back to the default
  // one; mirror the panel's own resolution so both land on the same chat.
  const mainAgentId = (
    agents.find((agent) => agent.id === "main") ??
    agents.find((agent) => agent.isDefault) ??
    agents[0]
  )?.id;

  const start = useCallback(() => {
    if (!mainAgentId) {
      setError("No agent available");
      setState("error");
      return;
    }
    setState("sending");
    setError(null);
    // Open first, so the panel is already on screen as the turn arrives.
    assist.open();
    const sessionKey = assist.ensureSessionKey(mainAgentId);
    // The panel mints its key client-side and only creates the chat when the
    // operator first types, so a panel that has never been used has no session
    // to deliver into. Create it (idempotent) before asking.
    void gw
      .request("sessions.create", { key: sessionKey, agentId: mainAgentId })
      .then(() => requestStorageCleanup(gw, { sessionKey, agentId: mainAgentId }))
      .then(() => setState("sent"))
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Couldn't start the storage cleanup");
        setState("error");
      });
  }, [assist, gw, mainAgentId]);

  return (
    <div className="mt-5 rounded-xl bg-[color-mix(in_srgb,hsl(var(--muted))_30%,hsl(var(--card)))] p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-[15rem] flex-1">
          <p className="text-sm font-medium text-foreground">Free up space</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Your assistant reclaims package and browser caches and expired backups. It shows you
            the plan first and asks before touching anything else: your chats, workspaces, memory
            and databases are never removed without you saying so.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {state === "sent" ? (
            <span className="text-xs text-muted-foreground">Asked your assistant — see the panel</span>
          ) : (
            <>
              {error ? <span className="text-xs text-destructive">{error}</span> : null}
              <Button variant="outline" size="sm" onClick={start} disabled={state === "sending"}>
                {state === "sending" ? "Asking…" : "Clean up storage"}
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const RESOURCE_SECTION_IDS = new Set([
  "memory",
  "cpu",
  "queues",
  "disk",
  "browser-processes",
  "top-processes",
]);
/** Arriving from the header dropdown, the destination section flashes an
 *  outline. It is an orientation cue, not a selection: a soft brand tint that
 *  clears quickly, rather than a heavy ring that sits there looking modal. */
const RESOURCE_SECTION_HIGHLIGHT_MS = 1_200;

function resourceSectionClassName(id: string, highlightedId: string | null): string {
  return [
    "scroll-mt-10 border-t border-border pt-10 outline outline-2 outline-offset-[5px] transition-[outline-color] motion-reduce:transition-none",
    highlightedId === id
      ? "outline-[hsl(var(--brand-icon)/0.35)] duration-0"
      : "outline-transparent duration-500",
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
      "runtime memory and command reservations, and read recent cleanup events. The charts remain a " +
      "visual page view. Monitoring and browser cleanup run automatically. The one action here is Clean " +
      "up storage, which asks the operator's agent to do the work rather than deleting anything itself. The " +
      "Queues section is read-only and has no agent tool yet.",
  },
  summary:
    "The Resources page: the machine's live resource monitor. Memory used against the machine's limit, " +
    "CPU, a pressure state (ok / elevated / high / critical), history graphs with pressure and restart " +
    "markers, a storage bar per disk broken into what is filling it (with a System share for everything " +
    "outside Arc's own folders) plus a Clean up storage button that hands the job to the operator's agent, " +
    "managed Chrome runtime and tab state, agent use and the ownership-proved " +
    "browser process footprint, the processes using the most memory, Arc's own runtime split, and " +
    "protected command memory, and a Queues section with the runtime's central queues (depth, wait and run " +
    "times over the last minute), the websocket's busiest methods and broadcasts, the busy command lanes and the " +
    "latest event-loop stalls. The header gauge links straight to each detailed section.",
  context:
    "The `ui-system` skill is the page layer. For a live reading or a recommendation while the operator " +
    "is elsewhere, the `resource_status` tool returns the live snapshot, managed-browser lifecycle, " +
    "recent automatic releases, and memory diagnosis without exposing browser paths or command text.",
  skills: ["ui-system"],
  panel: {
    autoOpen: true,
    title: "Resources",
    placeholder: "Ask about your machine's load…",
  },
});

export default function SystemResources() {
  useAssistDefinition(SYSTEM_ASSIST_DEF, "page");
  const location = useLocation();
  const navigate = useNavigate();
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const features = useFeatures();
  const { data } = useSystemResources();
  const queues = useSystemQueues();

  const [rangeKey, setRangeKey] = useState<RangeKey>("1h");
  const range = RANGES.find((r) => r.key === rangeKey) ?? RANGES[0];

  const [samples, setSamples] = useState<HistorySample[]>([]);
  const [events, setEvents] = useState<ResourceEventRow[]>([]);
  const [highlightedSectionId, setHighlightedSectionId] = useState<string | null>(null);
  // The window the charts' X axes span -- set together with the samples it
  // was fetched for, so axis and data always move as one.
  const [chartWindow, setChartWindow] = useState<{ fromMs: number; toMs: number } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  // Drives the charts' dimmed state while a range change is in flight. The
  // 60s background refresh sets it too, but that resolves in a frame or two
  // and the fade is short enough that it reads as a blink, not a flash.
  const [historyLoading, setHistoryLoading] = useState(false);
  const fetchRef = useRef(0);

  const connected = status === "connected";
  // features is only populated after hello-ok; older runtimes lack the RPCs
  // entirely and get the friendly empty state below instead of failed calls.
  const capable = (features?.methods ?? []).includes("system.resources.status");

  const doFetchHistory = useCallback(() => {
    if (!connected || !capable) return;
    const toMs = Date.now();
    const fromMs = toMs - range.ms;
    const id = ++fetchRef.current;
    setHistoryLoading(true);
    void Promise.all([
      gw.request("system.resources.history", { fromMs, resolution: range.resolution }),
      gw.request("system.resources.events", { fromMs }),
    ]).then(
      ([historyRes, eventsRes]) => {
        if (id !== fetchRef.current) return;
        setHistoryLoading(false);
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
        setHistoryLoading(false);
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
          // Drop the fragment now that it has done its job, so a later
          // re-render (or a return to this page) does not re-select the
          // section. A replace navigation keeps this client-side: no reload,
          // and no extra history entry to back through. It happens on the
          // highlight's own timer rather than immediately because clearing
          // the hash re-runs this effect, and that cleanup would otherwise
          // cancel the timer and strand the outline on screen.
          navigate(
            { pathname: location.pathname, search: location.search },
            { replace: true },
          );
        }, RESOURCE_SECTION_HIGHLIGHT_MS);
      });
    });
    return () => {
      window.cancelAnimationFrame(firstFrame);
      if (secondFrame) window.cancelAnimationFrame(secondFrame);
      if (highlightTimer) window.clearTimeout(highlightTimer);
    };
  }, [
    location.hash,
    location.key,
    location.pathname,
    location.search,
    navigate,
    connected,
    capable,
    data?.available,
  ]);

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

  // One explain button for every branch below. It used to be written inline on
  // the "runtime too old" branch only, so the page an operator actually reads
  // -- the happy path, with the live numbers on it -- was the one place that
  // could not explain itself.
  const explainAction = (
    <AssistExplainButton
      prompt="Explain this Resources page: what the pressure states mean, what I should do when memory is high, and what is safe to leave alone."
      title="Help with resources"
    />
  );

  // ---- non-happy paths -----------------------------------------------------

  if (connected && features && !capable) {
    return (
      <PageShell>
        <div className="space-y-10">
          <PageHeader
            icon={Cpu}
            title="Resources"
            titleAction={explainAction}
            description="CPU, memory, and pressure for this installation."
          />
          <div className="rounded-lg bg-card shadow-surface px-4 py-6 text-center">
            <p className="text-sm font-medium text-foreground">
              Resource monitoring isn't available on this runtime.
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              The connected runtime predates the resource monitor. Update the runtime to see live
              CPU, memory, and pressure data here.
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  // The runtime is capable but the monitor reports itself unavailable
  // (resources.enabled=false, or the sampler never produced a snapshot).
  // Without this branch the page would sit on "Waiting for the first resource
  // sample…" forever — a misleading loading state for a real configuration.
  if (connected && capable && data && !data.available) {
    return (
      <PageShell>
        <div className="space-y-10">
          <PageHeader
            icon={Cpu}
            title="Resources"
            titleAction={explainAction}
            description="CPU, memory, and pressure for this installation."
          />
          <div className="rounded-lg bg-card shadow-surface px-4 py-6 text-center">
            <p className="text-sm font-medium text-foreground">
              Resource monitoring is turned off on this runtime.
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              The runtime supports monitoring but is not currently sampling — it is disabled in the
              runtime configuration, or the monitor stopped after repeated errors. History from
              earlier sessions may still be available below once sampling resumes.
            </p>
          </div>
        </div>
      </PageShell>
    );
  }

  // ---- happy path ----------------------------------------------------------

  return (
    <PageShell>
      <div className="space-y-10">
        <PageHeader
          icon={Cpu}
          title="Resources"
          titleAction={explainAction}
          description="CPU, memory, and pressure for this installation, sampled every 10 seconds across the whole container."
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
          <Notice
            role="status"
            tone={governor.posture === "halt" || governor.posture === "shed" ? "danger" : "warning"}
            accent
          >
            <NoticeText>
              <span className="font-medium">Workload protection: {governor.posture}.</span>{" "}
              {governor.mode === "dark"
                ? "Arc is observing these restrictions without enforcing them."
                : governor.restrictions.join(" ") || "Background work is being reduced until pressure clears."}
            </NoticeText>
          </Notice>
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
              href="/admin/resources#memory"
            />
            <Metric
              label="CPU"
              value={snapshot.cpu.percent === null ? "–" : `${Math.round(snapshot.cpu.percent)}%`}
              sub={
                snapshot.cpu.cpuLimit !== null ? `of ${snapshot.cpu.cpuLimit} cores` : undefined
              }
              href="/admin/resources#cpu"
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
          <div className="rounded-lg bg-card shadow-surface px-4 py-3 text-xs text-muted-foreground">
            {connected
              ? "Waiting for the first resource sample…"
              : "Connecting to the runtime…"}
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
          <SectionHeader
            id="memory-heading"
            icon={MemoryStick}
            title="Memory"
            description="Working set over time against the machine's limit, with shaded bands where pressure begins."
            actions={
              snapshot &&
              (snapshot.memory.anonBytes !== undefined ||
                snapshot.memory.fileBytes !== undefined ||
                snapshot.recentPressurePeak) ? (
                <div className="text-left text-[11px] tabular-nums text-muted-foreground md:text-right">
                  {snapshot.memory.anonBytes !== undefined ||
                  snapshot.memory.fileBytes !== undefined ? (
                    <div>
                      {snapshot.memory.anonBytes !== undefined && snapshot.memory.anonBytes !== null
                        ? `${formatBytes(snapshot.memory.anonBytes)} private process memory`
                        : "private process memory unknown"}
                      {" · "}
                      {snapshot.memory.fileBytes !== undefined && snapshot.memory.fileBytes !== null
                        ? `${formatBytes(snapshot.memory.fileBytes)} file cache`
                        : "file cache unknown"}
                      {typeof snapshot.memory.slabReclaimableBytes === "number"
                        ? ` · ${formatBytes(snapshot.memory.slabReclaimableBytes)} kernel cache`
                        : null}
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
              ) : undefined
            }
          />
          <div className={chartBodyClassName(historyLoading)}>
            {historyError ? (
              <ChartEmpty>Failed to load history: {historyError}</ChartEmpty>
            ) : !hasMemSeries ? (
              <ChartEmpty>No history in this period yet</ChartEmpty>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={samples} margin={CHART_MARGIN}>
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
                    width={CHART_Y_AXIS_WIDTH}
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
          <SectionHeader
            id="cpu-heading"
            icon={Cpu}
            title="CPU"
            description="Processor use over the same window, and how much of it was held back by the container's limit."
            actions={
              /* Two series → legend so identity is never colour-alone. */
              <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 rounded-full bg-[hsl(var(--chart-1))]"
                  />
                  usage
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className="inline-block h-2 w-2 rounded-full bg-[hsl(var(--chart-4))]"
                  />
                  throttled
                </span>
              </div>
            }
          />
          <div className={chartBodyClassName(historyLoading)}>
            {historyError ? (
              <ChartEmpty>Failed to load history: {historyError}</ChartEmpty>
            ) : !hasCpuSeries ? (
              <ChartEmpty>No history in this period yet</ChartEmpty>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={samples} margin={CHART_MARGIN}>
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
                    width={CHART_Y_AXIS_WIDTH}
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

        {/* Queues: the central queues and the websocket, polled while shown.
            Not drawn against a runtime that predates system.queues.status. */}
        {queues.capable ? (
          <section
            id="queues"
            aria-labelledby="queues-heading"
            tabIndex={-1}
            className={resourceSectionClassName("queues", highlightedSectionId)}
          >
            <SectionHeader
              id="queues-heading"
              icon={Layers}
              title="Queues"
              description="Where work waits inside Arc: how many turns run against the turn limit and how many wait, how deep each queue is and how long its items wait and run, what the websocket spends per request and per broadcast, which command lanes are busy, and the latest stalls of the event loop."
            />
            <QueuesCard
              status={queues.status}
              error={queues.error}
              stale={queues.stale}
              receivedAtMs={queues.receivedAtMs}
              className={SECTION_BODY_CLASS}
            />
          </section>
        ) : null}

        {/* Disk (#138 Phase 5: live snapshot, display + alert only) */}
        <section
          id="disk"
          aria-labelledby="disk-heading"
          tabIndex={-1}
          className={resourceSectionClassName("disk", highlightedSectionId)}
        >
          <SectionHeader
            id="disk-heading"
            icon={HardDrive}
            title="Storage"
            description="What is filling each disk. Sizes come from a bounded scan, so a very large folder can read slightly low."
            actions={
              snapshot?.disk ? (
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
              ) : undefined
            }
          />
          {!snapshot?.disk || snapshot.disk.mounts.length === 0 ? (
            <p className={`text-sm text-muted-foreground ${SECTION_BODY_CLASS}`}>
              {snapshot
                ? "Disk usage is currently unknown — the watched mounts are unreadable, or this runtime predates disk monitoring."
                : "No disk data available."}
            </p>
          ) : (
            <div className={`space-y-8 ${SECTION_BODY_CLASS}`}>
              {diskMountBreakdowns(snapshot.disk.mounts, snapshot.disk.attribution).map(
                (breakdown, mountIndex) => {
                  const { mount } = breakdown;
                  // The overall disk state IS the worst mount's state, so
                  // only that mount's bar carries the pressure tone — a
                  // healthy mount must not render red because a sibling
                  // filled up.
                  const isWorst = mount.fraction === snapshot.disk?.fraction;
                  const tone: StatusToneKey = isWorst
                    ? pressureTone(snapshot.disk?.state ?? "ok")
                    : "ok";
                  return (
                    <div key={mount.path}>
                      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <span
                          className="min-w-0 truncate font-medium text-foreground"
                          title={mount.path}
                        >
                          {diskMountName(mount.label)}
                        </span>
                        <span className="shrink-0 text-sm tabular-nums text-muted-foreground">
                          {formatBytes(breakdown.usedBytes)} used ·{" "}
                          <span className={tone === "bad" ? "font-medium text-destructive" : ""}>
                            {formatBytes(mount.freeBytes)} free
                          </span>{" "}
                          of {formatBytes(mount.totalBytes)}
                        </span>
                      </div>
                      <StorageBar breakdown={breakdown} tone={tone} />
                      <StorageLegend breakdown={breakdown} />
                      {/* Under the main disk only: it is the one holding the
                          reclaimable caches, and repeating the offer per mount
                          would read as several different cleanups. */}
                      {mountIndex === 0 ? <StorageCleanupPanel /> : null}
                    </div>
                  );
                },
              )}
              {!snapshot.disk.attribution || snapshot.disk.attribution.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  The breakdown by category has not been measured yet. It appears after the next
                  storage scan.
                </p>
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
          <SectionHeader
            id="browser-processes-heading"
            icon={Globe}
            title="Browser"
            description="Chrome can stay open between agent actions and splits one profile across several processes. Agent use means a live attachment or work happening now; opening a viewer alone does not count."
            actions={
              <StatusPill
                tone={managedBrowserRunning ? "ok" : "unknown"}
                label={managedBrowserStatusLabel}
              />
            }
          />

          {!data ? (
            <p className={`text-sm text-muted-foreground ${SECTION_BODY_CLASS}`}>
              Waiting for managed-browser diagnostics…
            </p>
          ) : !browser ? (
            <p className={`text-sm text-muted-foreground ${SECTION_BODY_CLASS}`}>
              Managed-browser diagnostics are unavailable on this runtime. Update it to see warm
              sessions, ownership-proved process totals, and recent automatic releases.
            </p>
          ) : (
            <div className={`space-y-8 ${SECTION_BODY_CLASS}`}>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className={PANEL_CLASS}>
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Managed Chrome
                  </div>
                  <div className="mt-0.5 text-sm font-medium text-foreground">
                    {managedBrowserState}
                  </div>
                </div>
                <div className={PANEL_CLASS}>
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Agent browser use
                  </div>
                  <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                    {agentBrowserUseLabel}
                  </div>
                </div>
                <div className={PANEL_CLASS}>
                  <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                    Owned processes
                  </div>
                  <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                    {browser.processes.count === null ? "Not measured" : browser.processes.count}
                  </div>
                </div>
                <div className={PANEL_CLASS}>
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
                    ? "Managed Chrome processes are present, but Arc could not match them to a running profile."
                    : managedBrowserProcessCount === 0
                      ? "No managed Chrome process is running."
                      : "Arc could not inspect the managed Chrome process state."}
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
                  excluded because Arc cannot prove process ownership.
                </p>
              ) : null}

              {/* Only shown once there is something to report: an empty
                  release log is the normal state and says nothing useful. */}
              {recentBrowserReleases.length > 0 ? (
                <SubSection title="Recent automatic releases">
                  <ul className="divide-y divide-border overflow-hidden rounded-lg bg-card shadow-surface">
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
                </SubSection>
              ) : null}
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
          <SectionHeader
            id="top-processes-heading"
            icon={ListOrdered}
            title="Top processes"
            description={(
              <>
                The eight largest processes by resident memory in the latest sample. Chrome's full
                managed total is in the Browser section above, because it is spread across many
                processes.
                {snapshot?.gateway ? (
                  <span className="mt-1 flex items-center gap-1.5 font-semibold text-foreground">
                    <InfoHint label="What resident memory means">
                      Resident memory includes code and runtime reservation, so a high figure is
                      not by itself evidence of a leak. Live JS shows the objects the app is
                      actively retaining.
                    </InfoHint>
                    Arc itself is using {formatBytes(snapshot.gateway.rssBytes)} resident memory.
                  </span>
                ) : null}
              </>
            )}
          />

          <div className={`space-y-6 ${SECTION_BODY_CLASS}`}>
            {snapshot?.gateway ? (
              <div>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <div className={PANEL_CLASS}>
                    <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      Live JS
                    </div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                      {formatBytes(snapshot.gateway.heapUsedBytes)}
                    </div>
                  </div>
                  <div className={PANEL_CLASS}>
                    <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      JS heap held
                    </div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                      {formatBytes(snapshot.gateway.heapTotalBytes)}
                    </div>
                  </div>
                  <div className={PANEL_CLASS}>
                    <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      External data
                    </div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                      {formatBytes(snapshot.gateway.externalBytes)}
                    </div>
                  </div>
                  <div className={PANEL_CLASS}>
                    <div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                      Uptime
                    </div>
                    <div className="mt-0.5 text-sm font-medium tabular-nums text-foreground">
                      {formatElapsed(snapshot.gateway.uptimeSeconds * 1000)}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            <div>
              {execReservations && execReservations.reservationCount > 0 ? (
                <p className="mb-3 text-xs text-muted-foreground">
                  {execReservations.reservationCount} active command reservation
                  {execReservations.reservationCount === 1 ? " protects" : "s protect"}{" "}
                  <span className="font-medium tabular-nums text-foreground">
                    {formatBytes(execReservations.activeReservedBytes)}
                  </span>{" "}
                  while those commands start or run.
                </p>
              ) : null}

              {!snapshot || snapshot.topProcesses.length === 0 ? (
                <p className="text-sm text-muted-foreground">No process data available.</p>
              ) : (
                <table className="w-full">
                  <thead>
                    <tr className="text-xs uppercase tracking-wider text-muted-foreground">
                      <th className="pb-3 text-left font-medium">Process</th>
                      <th className="pb-3 text-left font-medium">PID</th>
                      <th className="pb-3 text-right font-medium">Memory (RSS)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.topProcesses.map((proc) => (
                      <tr key={proc.pid} className="border-t border-border">
                        <td className="max-w-[320px] py-2 text-sm text-foreground">
                          <div className="truncate">{proc.name}</div>
                          {proc.owner ? (
                            <div className="text-[11px] text-muted-foreground">Managed command</div>
                          ) : null}
                        </td>
                        <td className="py-2 text-sm tabular-nums text-muted-foreground">
                          {proc.pid}
                        </td>
                        <td className="py-2 text-right text-sm tabular-nums text-foreground">
                          {formatBytes(proc.rssBytes)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </section>
      </div>
    </PageShell>
  );
}
