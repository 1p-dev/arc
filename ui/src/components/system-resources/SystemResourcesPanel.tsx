import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { formatBytes } from "@/lib/bytes";
import {
  displayProcessName,
  pressureTone,
  type BrowserResourceStatus,
  type CgroupMode,
  type ExecReservationStatus,
  type ResourceSnapshot,
  type SystemResourcesRingPoint,
} from "@/monitors/system-resources";
import { Sparkline } from "./Sparkline";

const TIER_LABELS: Record<CgroupMode, string> = {
  v2: "Container",
  v1: "Container",
  none: "Process (dev)",
};

/** Text tone for the headline numbers, driven by the SERVER pressure state. */
function toneTextClass(tone: "ok" | "warn" | "bad"): string {
  if (tone === "bad") return "text-destructive";
  if (tone === "warn") return "text-[hsl(var(--status-warn))]";
  return "text-foreground";
}

/** "2 cores" / "1 core" / "of 0.5 cores" -- fractional quotas read oddly as a
 *  bare count, so they get the "of" phrasing from the plan's risk note. */
function coresLabel(cores: number): string {
  if (Number.isInteger(cores)) return `${cores} ${cores === 1 ? "core" : "cores"}`;
  return `of ${cores} cores`;
}

/**
 * Dropdown body for the topbar system-resources chip. Pure presentation: the
 * chip owns the trigger, portal shell, and open/close state.
 */
export function SystemResourcesPanel({
  snapshot,
  recent,
  stale,
  browser,
  execReservations,
  agentsRunning,
  activeJobs,
  scheduledTasks,
  onClose,
}: {
  snapshot: ResourceSnapshot;
  recent: SystemResourcesRingPoint[];
  stale: boolean;
  browser: BrowserResourceStatus | null;
  execReservations: ExecReservationStatus | null;
  agentsRunning: number;
  activeJobs: number;
  scheduledTasks: number;
  onClose: () => void;
}) {
  const tone = pressureTone(snapshot.state);
  const valueClass = `text-xs tabular-nums font-semibold ${toneTextClass(tone)}`;

  const { memory, cpu, activity } = snapshot;

  // CPU sparkline: 0..1 fractions of the whole envelope. Null samples (first
  // tick, counter resets) are skipped rather than drawn as zero dips.
  const cpuValues = recent
    .filter((s) => s.cpuPercent !== null)
    .map((s) => (s.cpuPercent as number) / 100);

  // Memory sparkline: fraction of the limit when one exists. Without a limit
  // there is no meaningful denominator, so normalise against the window's own
  // peak -- the shape still shows growth, just not headroom.
  const memLimit = memory.limitBytes && memory.limitBytes > 0 ? memory.limitBytes : null;
  const memSamples = recent.filter((s) => s.memUsedBytes !== null);
  const memPeak = Math.max(...memSamples.map((s) => s.memUsedBytes as number), 1);
  const memValues = memSamples.map((s) => (s.memUsedBytes as number) / (memLimit ?? memPeak));
  const ownedBrowserSessionCount = browser?.sessions.filter((session) => session.owned).length ?? 0;
  const browserProfiles = browser?.profiles ?? [];
  const runningBrowserProfileCount = browserProfiles.filter(
    (profile) => profile.state === "running",
  ).length;
  const browserTabCount =
    browserProfiles.length > 0 &&
    browserProfiles.every(
      (profile) => typeof profile.tabCount === "number" && Number.isFinite(profile.tabCount),
    )
      ? browserProfiles.reduce((total, profile) => total + (profile.tabCount ?? 0), 0)
      : null;
  const browserProcessCount = browser?.processes.count;
  const browserValue = browser
    ? browserProfiles.length > 0
      ? [
          browserTabCount === null
            ? runningBrowserProfileCount > 0
              ? `${runningBrowserProfileCount} running`
              : `${browserProfiles.length} starting`
            : `${browserTabCount} ${browserTabCount === 1 ? "tab" : "tabs"}`,
          browserProcessCount === null
            ? "processes not measured"
            : `${browserProcessCount} ${browserProcessCount === 1 ? "process" : "processes"}`,
        ].join(" · ")
      : browserProcessCount === null
        ? "unknown"
        : browserProcessCount === 0 && ownedBrowserSessionCount === 0
          ? "none warm"
          : `${browserProcessCount} ${browserProcessCount === 1 ? "process" : "processes"}`
    : "details";
  const linkClass =
    "group block rounded-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
  const rowLinkClass = `${linkClass} flex w-full items-center justify-between px-3 py-2 text-xs`;

  return (
    <div>
      {/* Title row -- same idiom as the other topbar dropdown panels. */}
      <div className="px-3 pt-3 pb-1.5 flex items-center justify-between gap-2">
        <Link
          to="/admin/resources"
          onClick={onClose}
          className="rounded-sm text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          Resources
        </Link>
        <span className="text-[10px] font-medium text-muted-foreground bg-muted rounded-full px-2 py-0.5">
          {TIER_LABELS[snapshot.cgroupMode] ?? snapshot.cgroupMode}
        </span>
      </div>

      {stale && (
        <div className="mx-3 mb-1.5 rounded-md border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.12)] px-2.5 py-1.5 text-[11px] leading-snug text-[hsl(var(--status-warn))]">
          Readings are stale: no fresh sample from the gateway.
        </div>
      )}

      {/* Memory first, then CPU -- matches both the chip readout and the
          System page's chart order. */}
      <div className="px-1 pb-2 space-y-1">
        {/* Memory */}
        <Link
          to="/admin/resources#memory"
          onClick={onClose}
          className={`${linkClass} px-2 py-1.5`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">Memory</span>
            <span className="flex items-center gap-1">
              <span className={valueClass}>
                {memLimit && memory.fraction !== null
                  ? `${formatBytes(memory.workingSetBytes)} / ${formatBytes(memLimit)} · ${Math.round(memory.fraction * 100)}%`
                  : `${formatBytes(memory.workingSetBytes)} used`}
              </span>
              <ChevronRight
                aria-hidden="true"
                className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
              />
            </span>
          </div>
          <Sparkline values={memValues} colorVar="--chart-2" className="h-8 w-full mt-1" />
          {!memLimit && (
            <div className="text-[10px] text-muted-foreground mt-0.5">no memory limit</div>
          )}
        </Link>

        {/* CPU */}
        <Link
          to="/admin/resources#cpu"
          onClick={onClose}
          className={`${linkClass} px-2 py-1.5`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">CPU</span>
            <span className="flex items-center gap-1">
              <span className={valueClass}>
                {cpu.percent === null ? "–" : `${Math.round(cpu.percent)}%`}
              </span>
              <ChevronRight
                aria-hidden="true"
                className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
              />
            </span>
          </div>
          <Sparkline values={cpuValues} colorVar="--chart-1" className="h-8 w-full mt-1" />
          {cpu.cpuLimit !== null && (
            <div className="text-[10px] text-muted-foreground mt-0.5">
              {coresLabel(cpu.cpuLimit)}
            </div>
          )}
        </Link>
      </div>

      {/* Disk (#138 Phase 5): worst watched mount; absent on older gateways. */}
      {snapshot.disk && snapshot.disk.mounts.length > 0 && (
        <Link
          to="/admin/resources#disk"
          onClick={onClose}
          className={`${rowLinkClass} border-t border-border`}
        >
          <span className="text-muted-foreground">Disk</span>
          <span className="flex items-center gap-1">
            <span
              className={`tabular-nums ${
                pressureTone(snapshot.disk.state) === "ok"
                  ? "text-foreground"
                  : toneTextClass(pressureTone(snapshot.disk.state))
              }`}
            >
              {snapshot.disk.fraction !== null
                ? `${Math.round(snapshot.disk.fraction * 100)}% used`
                : "unknown"}
              {" · "}
              {formatBytes(
                snapshot.disk.mounts.reduce(
                  (worst, m) => (m.fraction > worst.fraction ? m : worst),
                  snapshot.disk.mounts[0],
                ).freeBytes,
              )}{" "}
              free
            </span>
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
            />
          </span>
        </Link>
      )}

      <Link
        to="/admin/resources#browser-processes"
        onClick={onClose}
        className={`${rowLinkClass} border-t border-border`}
      >
        <span className="text-muted-foreground transition-colors group-hover:text-foreground">
          Managed browsers
        </span>
        <span className="flex items-center gap-1 text-foreground tabular-nums">
          {browserValue}
          {browser?.processes.privateBytes !== null && browser?.processes.privateBytes !== undefined
            ? ` · ${formatBytes(browser.processes.privateBytes)} private`
            : ""}
          <ChevronRight
            aria-hidden="true"
            className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
          />
        </span>
      </Link>

      {/* Runtime activity from the resource snapshot. */}
      <div className="border-t border-border divide-y divide-border">
        <Link
          to="/manage/active-agents/by-project?scope=all"
          onClick={onClose}
          className={rowLinkClass}
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Commands</span>
          <span className="flex items-center gap-1 text-foreground">
            <span className="flex flex-col items-end tabular-nums">
              <span title={`${activity.activeTasks} active, ${activity.queuedTasks} queued`}>
                {activity.activeTasks} active · {activity.queuedTasks} queued
              </span>
              {execReservations && execReservations.reservationCount > 0 ? (
                <span className="text-[10px] text-muted-foreground">
                  {formatBytes(execReservations.activeReservedBytes)} protected
                </span>
              ) : null}
            </span>
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
        <Link
          to="/manage/active-agents/by-project?scope=all"
          onClick={onClose}
          className={rowLinkClass}
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Agents running</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {agentsRunning}
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
        <Link
          to="/jobs/view/active?scope=all"
          onClick={onClose}
          className={rowLinkClass}
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Jobs</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {activeJobs} active
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
        <Link
          to="/cron?scope=all"
          onClick={onClose}
          className={rowLinkClass}
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Scheduled tasks</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {scheduledTasks} enabled
            <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </Link>
      </div>

      {/* Top processes (largest RSS first, server pre-sorted) */}
      {snapshot.topProcesses.length > 0 && (
        <Link
          to="/admin/resources#top-processes"
          onClick={onClose}
          className={`${linkClass} border-t border-border px-3 py-2 space-y-1`}
        >
          <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
            <span>Top processes</span>
            <ChevronRight
              aria-hidden="true"
              className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5"
            />
          </div>
          {snapshot.topProcesses.slice(0, 5).map((proc) => (
            <div key={proc.pid} className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate text-foreground">
                {displayProcessName(proc.name)}
                <span className="ml-1.5 text-[10px] text-muted-foreground tabular-nums">
                  {proc.pid}
                </span>
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatBytes(proc.rssBytes)}
              </span>
            </div>
          ))}
        </Link>
      )}

      <div className="border-t border-border">
        <Link
          to="/admin/resources"
          onClick={onClose}
          className="block w-full px-3 py-2 text-left text-xs font-medium text-primary transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          Open Resources page →
        </Link>
      </div>
    </div>
  );
}
