import { useCallback, useState } from "react";
import { Cpu } from "lucide-react";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone } from "@/monitors/system-resources";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HEADER_POPOVER_MARKER } from "@/lib/header-popover";
import { cn } from "@/lib/utils";
import { useAlertAttention } from "@/hooks/use-alert-attention";
import {
  CORNER_POPUP_PLACEMENT,
  CORNER_SEGMENT_CLASS,
  SEGMENT_ICON_CLASS,
  SEGMENT_ICON_STROKE,
  SegmentDim,
  ShellTouchReach,
} from "@/components/shell/corner-segments";
import { RollingNumber } from "./RollingNumber";
import { SystemResourcesPanel } from "./SystemResourcesPanel";

/** Near-max threshold: a value at or beyond 90% of its ceiling blinks red. */
const NEAR_MAX_PCT = 90;

/** Compact byte figure for the chip readout: "400M", "3.2G". Deliberately
 *  terser than formatBytes -- the chip has ~3 characters of width. */
// eslint-disable-next-line react-refresh/only-export-components -- Exported for the pure formatter test.
export function compactBytes(bytes: number): string {
  const GB = 1024 ** 3;
  if (bytes >= GB) {
    const g = bytes / GB;
    return `${g >= 10 ? Math.round(g) : g.toFixed(1)}G`;
  }
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))}M`;
}

/** The corner readout's byte figure, the mock's "2.1 GB": a space and the
 *  unit, one decimal under 10 GB, whole megabytes below a gigabyte. */
// eslint-disable-next-line react-refresh/only-export-components -- Exported for the registry's preview and its test.
export function segmentBytes(bytes: number): string {
  const GB = 1024 ** 3;
  if (bytes >= GB) {
    const g = bytes / GB;
    return `${g >= 10 ? Math.round(g) : g.toFixed(1)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/**
 * The resource button: absolute memory ("400M") stacked over its share of
 * the container limit ("30%"). The whole button turns red when memory or CPU
 * is at or beyond 90% of its ceiling, while the expanded panel carries the
 * full resource detail. The monitor is capability-gated, so older runtimes
 * render no button rather than a dead indicator.
 *
 * Two triggers for one panel. `corner` (default) is the floating status
 * corner's h-8 round trigger (private-repo/1p/plans/ui-shell/ rulings 4 and 22, B21): opaque
 * bg-card on the raised tier with the inset square backing, the readout dimmed
 * through colour when stale rather than opacity, the panel below at the
 * corner's placement with its nub and its rounding (CORNER_POPUP_PLACEMENT,
 * B45; data-shell-corner) and an alert's ripple and pulse played three times
 * then still (B50); it is the form the corner shows on a phone, where the
 * pill is left out. `readout` is the corner's text segment (B16, B31): the
 * cpu glyph, the memory amount and the muted percent in one row inside the
 * corner's pill, the same panel below it, and the alert as the red fill alone
 * (no ripple, no pulse).
 *
 * Neither form carries the active-jobs badge any more (B67): the running
 * count is the jobs segment's value (JobsSegment, ActiveJobsCount). The job
 * stats still come in for the panel's Jobs and Scheduled tasks rows.
 */
export function SystemResourcesChip({
  activeJobs,
  scheduledTasks,
  variant = "corner",
}: {
  activeJobs: number;
  scheduledTasks: number;
  variant?: "corner" | "readout";
}) {
  const readout = variant === "readout";
  const { data } = useSystemResources();
  const [open, setOpen] = useState(false);

  const snapshot = data?.snapshot ?? null;
  const resourcesReady = Boolean(data?.available && snapshot);
  const cpuPct = snapshot?.cpu.percent ?? null;
  const memPct = snapshot?.memory.fraction !== null && snapshot?.memory.fraction !== undefined
    ? snapshot.memory.fraction * 100
    : null;
  const tone = snapshot ? pressureTone(snapshot.state) : null;
  const memNearMax = memPct !== null && memPct >= NEAR_MAX_PCT;
  const cpuNearMax = cpuPct !== null && cpuPct >= NEAR_MAX_PCT;
  const activeAlertKeys = [
    tone === "bad" && snapshot ? `pressure:${snapshot.state}` : null,
    memNearMax ? "memory:near-max" : null,
    cpuNearMax ? "cpu:near-max" : null,
  ].filter((value): value is string => value !== null);
  const {
    acknowledge: acknowledgeResourceAlerts,
    shouldAnimate: shouldAnimateResourceAlert,
  } = useAlertAttention(activeAlertKeys, { ready: resourcesReady, selected: open });
  // The attention motion runs three times and stops, the button staying red
  // (B50). Keyed on the alerts, so a new or changed one plays it again.
  const resourceAttentionKey = activeAlertKeys.join("|");
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) acknowledgeResourceAlerts();
  }, [acknowledgeResourceAlerts]);

  // No data (older runtime / not connected), monitor disabled on the server,
  // or no snapshot yet -- render nothing at all, keeping the corner clean.
  if (!data || !data.available || !snapshot || tone === null) return null;

  // Stale when EITHER side says so: the server's flag catches a wedged
  // sampler, the client comparison catches a dead poll/WS path. Recomputed on
  // every poll-driven re-render (the monitor emits change OR error each 15s
  // cycle), so no dedicated timer is needed in an always-mounted component.
  const stale =
    data.stale || isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now());
  const memStr = compactBytes(snapshot.memory.workingSetBytes);
  const cpuStr = cpuPct === null ? "–" : `${Math.round(cpuPct)}%`;
  const memPctStr = memPct === null ? "–" : `${Math.round(memPct)}%`;
  const resourceAlert = activeAlertKeys.length > 0;

  // Memory is the compact readout. CPU remains in the title and full panel; if
  // it reaches its ceiling, the whole button turns red so the alert is visible.
  // The neutral readout is the surface's own text colour, and stale readings
  // go muted (ruling 4: dim through colour, never opacity). In the readout the
  // red fill is the whole of the alert: no pulse on its text, no ripple.
  const neutralMemClass = stale ? "text-muted-foreground" : "text-foreground";
  const neutralPercentClass = "text-muted-foreground";
  const pulseClass = shouldAnimateResourceAlert && !readout ? "alert-text-pulse" : "";
  const memClass = memNearMax
    ? `text-destructive-foreground ${pulseClass}`
    : resourceAlert
      ? "text-destructive-foreground"
      : tone === "warn"
        ? "text-[hsl(var(--status-warn))]"
        : neutralMemClass;
  const percentClass = memNearMax || cpuNearMax
    ? `${resourceAlert ? "text-destructive-foreground" : "text-destructive"} ${pulseClass}`
    : resourceAlert
      ? "text-destructive-foreground"
      : neutralPercentClass;

  const title = stale
    ? "Resources: readings are stale (no fresh sample from the runtime)"
    : `Resources: memory ${memStr}${memPct !== null ? ` (${Math.round(memPct)}% of limit)` : ""} · CPU ${cpuStr} (${snapshot.state})`;

  // The corner's placement and nub (B45). The content stays unclipped so the
  // nub, which Radix draws just outside it, shows; the scroller inside clips,
  // at the panel's own rounding.
  const panel = (
    <PopoverContent
      {...CORNER_POPUP_PLACEMENT}
      {...HEADER_POPOVER_MARKER}
      data-shell-corner=""
      className="z-[600] w-72 p-0"
    >
      <div className="max-h-[calc(100vh-5rem)] overflow-y-auto overscroll-contain rounded-[inherit]">
        <SystemResourcesPanel
          snapshot={snapshot}
          recent={data.recent}
          stale={stale}
          browser={data.browser}
          execReservations={data.execReservations}
          agentsRunning={data.agentsRunning ?? 0}
          activeJobs={activeJobs}
          scheduledTasks={scheduledTasks}
          onClose={() => setOpen(false)}
        />
      </div>
    </PopoverContent>
  );

  if (readout) {
    // A direct child of the pill, as the providers segment is, so it takes
    // the pill's hairline, end rounding and end padding itself; the wrapper
    // it had was there for the active-jobs badge (gone, B67). Stale readings
    // read muted; an alert fills the segment red as the round trigger fills,
    // and the fill is the whole of it: no ripple, whose ring stood outside
    // the segment as a square over the round pill.
    return (
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-shell-corner-readout="resources"
            className={cn(
              CORNER_SEGMENT_CLASS,
              "relative shrink-0 select-none",
              resourceAlert &&
                "bg-destructive text-destructive-foreground hover:bg-destructive/90 data-[state=open]:bg-destructive/90",
            )}
            title={title}
            aria-label="System resources"
          >
            <Cpu
              className={cn(SEGMENT_ICON_CLASS, stale && !resourceAlert && "text-muted-foreground")}
              strokeWidth={SEGMENT_ICON_STROKE}
              aria-hidden="true"
            />
            <span className={memClass}>{stale ? "MEM" : segmentBytes(snapshot.memory.workingSetBytes)}</span>
            <SegmentDim className={percentClass}>{stale ? "·" : memPctStr}</SegmentDim>
          </button>
        </PopoverTrigger>
        {panel}
      </Popover>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "group relative flex shrink-0 flex-col items-center justify-center gap-0.5 transition-all select-none",
            // The floating row's surface (.shell-float, B34) as a 32px circle.
            "shell-float w-8",
            resourceAlert
              ? "border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90"
              // Open, it takes the pressed tone the mock gives its round buttons.
              : "text-foreground hover:bg-accent data-[state=open]:bg-accent",
          )}
          title={title}
          aria-label="System resources"
        >
          <RollingNumber
            key={`mem-${resourceAttentionKey}`}
            value={stale ? "MEM" : memStr}
            className={`text-[10px] font-bold tabular-nums tracking-tight ${memClass}`}
          />
          <RollingNumber
            key={`pct-${resourceAttentionKey}`}
            value={stale ? "·" : memPctStr}
            className={`text-[10px] font-bold tabular-nums tracking-tight ${percentClass}`}
          />
          {resourceAlert && shouldAnimateResourceAlert ? (
            <span key={`ripple-${resourceAttentionKey}`} aria-hidden="true" data-alert-ripple className="alert-bell-ripple" />
          ) : null}
          {/* On a phone, where this round form stands in for the segment,
              a finger gets about 44px (dev-skills/ui-responsive). */}
          <ShellTouchReach />
        </button>
      </PopoverTrigger>
      {panel}
    </Popover>
  );
}
