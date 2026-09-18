import { useCallback, useState, type CSSProperties } from "react";
import { useNavigate } from "react-router-dom";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone } from "@/monitors/system-resources";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { HEADER_POPOVER_MARKER, HEADER_POPOVER_SIDE_OFFSET } from "@/lib/header-popover";
import { useAlertAttention } from "@/hooks/use-alert-attention";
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

/**
 * Top-bar resource button: absolute memory ("400M") stacked over its share of
 * the container limit ("30%"). It uses the same 40px frost-button anatomy as
 * the other header actions. The whole button turns red when memory or CPU is
 * at or beyond 90% of its ceiling, while the expanded panel carries the full
 * resource detail. The monitor is capability-gated, so older runtimes render
 * no button rather than a dead indicator.
 */
export function SystemResourcesChip({
  activeJobs,
  scheduledTasks,
}: {
  activeJobs: number;
  scheduledTasks: number;
}) {
  const { data } = useSystemResources();
  const navigate = useNavigate();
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
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) acknowledgeResourceAlerts();
  }, [acknowledgeResourceAlerts]);
  const openActiveJobs = useCallback(() => {
    setOpen(false);
    navigate("/jobs/view/active?scope=all");
  }, [navigate]);

  // No data (older runtime / not connected), monitor disabled on the server,
  // or no snapshot yet -- render nothing at all, keeping the topbar clean.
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
  const memClass = memNearMax
    ? `text-destructive-foreground ${shouldAnimateResourceAlert ? "animate-pulse" : ""}`
    : open
      ? "text-foreground"
      : resourceAlert
        ? "text-destructive-foreground"
        : tone === "warn"
          ? "text-[hsl(var(--status-warn))]"
          : "text-[hsl(var(--topbar-icon-color))]";
  const percentClass = memNearMax || cpuNearMax
    ? `${resourceAlert ? "text-destructive-foreground" : "text-destructive"} ${shouldAnimateResourceAlert ? "animate-pulse" : ""}`
    : open
      ? "text-foreground"
      : "text-[hsl(var(--topbar-icon-color))]";

  const title = stale
    ? "Resources: readings are stale (no fresh sample from the runtime)"
    : `Resources: memory ${memStr}${memPct !== null ? ` (${Math.round(memPct)}% of limit)` : ""} · CPU ${cpuStr} (${snapshot.state})`;

  return (
    <div className="relative h-10 w-10 shrink-0">
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className={`group relative flex h-10 w-10 flex-col items-center justify-center gap-0.5 rounded-xl transition-all select-none ${
              resourceAlert
                ? `${shouldAnimateResourceAlert ? "alert-bell-flash " : ""}border border-destructive bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90`
                : "topbar-frost"
            } data-[state=open]:border-[hsl(var(--card-foreground))] data-[state=open]:bg-[hsl(var(--card-foreground))] data-[state=open]:text-[hsl(var(--card))] ${stale ? "opacity-60" : ""}`}
            title={title}
            aria-label="System resources"
          >
            <RollingNumber
              value={stale ? "MEM" : memStr}
              className={`text-[10px] font-bold tabular-nums tracking-tight ${memClass} group-data-[state=open]:text-[hsl(var(--card))]`}
            />
            <RollingNumber
              value={stale ? "·" : memPctStr}
              className={`text-[10px] font-bold tabular-nums tracking-tight ${percentClass} group-data-[state=open]:text-[hsl(var(--card))]`}
            />
            <span
              aria-hidden
              className="pointer-events-none absolute left-1/2 -ml-2 top-full -mt-px hidden h-0 w-0 border-x-[8px] border-x-transparent border-t-[13px] border-t-[hsl(var(--card-foreground))] origin-top animate-in fade-in-0 zoom-in-50 duration-200 group-data-[state=open]:block"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          sideOffset={HEADER_POPOVER_SIDE_OFFSET}
          {...HEADER_POPOVER_MARKER}
          className="z-[600] max-h-[calc(100vh-5rem)] w-72 overflow-y-auto overscroll-contain rounded-t-none p-0"
        >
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
        </PopoverContent>
      </Popover>
      {activeJobs > 0 ? (
        <button
          type="button"
          onClick={openActiveJobs}
          className="absolute -right-3.5 -top-3.5 z-[2] flex h-8 w-8 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
          aria-label={`Open ${activeJobs} active job${activeJobs === 1 ? "" : "s"}`}
          title="Open active jobs"
        >
          {/* The rotating glow is the compositor-only .spin-glow-ring, not
              .automation-glow: this badge is lit whenever a job runs, on
              every page, and the old glow repainted the page each frame. */}
          <span
            className="relative flex h-5 min-w-[1.2rem] items-center justify-center rounded-full bg-white px-1 text-[11px] font-bold text-[hsl(var(--brand-950))] shadow-sm"
            style={{ ["--spin-glow"]: "var(--primary)", ["--spin-glow-offset"]: "1.5px", ["--spin-glow-width"]: "1.5px" } as CSSProperties}
          >
            <span aria-hidden className="spin-glow-ring" />
            <span className="relative z-[1]">{activeJobs > 9 ? "9+" : activeJobs}</span>
          </span>
        </button>
      ) : null}
    </div>
  );
}
