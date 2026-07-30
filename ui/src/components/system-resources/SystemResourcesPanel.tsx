import { useNavigate } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { formatBytes } from "@/lib/bytes";
import {
  displayProcessName,
  pressureTone,
  type CgroupMode,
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
  agentsRunning,
  activeJobs,
  scheduledTasks,
  onClose,
}: {
  snapshot: ResourceSnapshot;
  recent: SystemResourcesRingPoint[];
  stale: boolean;
  agentsRunning: number;
  activeJobs: number;
  scheduledTasks: number;
  onClose: () => void;
}) {
  const navigate = useNavigate();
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

  return (
    <div>
      {/* Title row -- same idiom as the other topbar dropdown panels. */}
      <div className="px-3 pt-3 pb-1.5 flex items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
          Resources
        </span>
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
      <div className="px-3 pb-2 space-y-3">
        {/* Memory */}
        <div>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">Memory</span>
            <span className={valueClass}>
              {memLimit && memory.fraction !== null
                ? `${formatBytes(memory.workingSetBytes)} / ${formatBytes(memLimit)} · ${Math.round(memory.fraction * 100)}%`
                : `${formatBytes(memory.workingSetBytes)} used`}
            </span>
          </div>
          <Sparkline values={memValues} colorVar="--chart-2" className="h-8 w-full mt-1" />
          {!memLimit && (
            <div className="text-[10px] text-muted-foreground mt-0.5">no memory limit</div>
          )}
        </div>

        {/* CPU */}
        <div>
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">CPU</span>
            <span className={valueClass}>
              {cpu.percent === null ? "–" : `${Math.round(cpu.percent)}%`}
            </span>
          </div>
          <Sparkline values={cpuValues} colorVar="--chart-1" className="h-8 w-full mt-1" />
          {cpu.cpuLimit !== null && (
            <div className="text-[10px] text-muted-foreground mt-0.5">
              {coresLabel(cpu.cpuLimit)}
            </div>
          )}
        </div>
      </div>

      {/* Disk (#138 Phase 5): worst watched mount; absent on older gateways. */}
      {snapshot.disk && snapshot.disk.mounts.length > 0 && (
        <div className="border-t border-border px-3 py-2 flex items-center justify-between text-xs">
          <span className="text-muted-foreground">Disk</span>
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
        </div>
      )}

      {/* Runtime activity from the resource snapshot. */}
      <div className="border-t border-border divide-y divide-border">
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/manage/active-agents/by-project");
          }}
          className="group flex w-full items-center justify-between px-3 py-2 text-xs transition-colors hover:bg-accent"
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Commands</span>
          <span
            className="flex items-center gap-1 tabular-nums text-foreground"
            title={`${activity.activeTasks} active, ${activity.queuedTasks} queued`}
          >
            {activity.activeTasks} active · {activity.queuedTasks} queued
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/manage/active-agents/by-project");
          }}
          className="group flex w-full items-center justify-between px-3 py-2 text-xs transition-colors hover:bg-accent"
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Agents running</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {agentsRunning}
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/jobs?view=active");
          }}
          className="group flex w-full items-center justify-between px-3 py-2 text-xs transition-colors hover:bg-accent"
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Jobs</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {activeJobs} active
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/cron");
          }}
          className="group flex w-full items-center justify-between px-3 py-2 text-xs transition-colors hover:bg-accent"
        >
          <span className="text-muted-foreground transition-colors group-hover:text-foreground">Scheduled tasks</span>
          <span className="flex items-center gap-1 tabular-nums text-foreground">
            {scheduledTasks} enabled
            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
          </span>
        </button>
      </div>

      {/* Top processes (largest RSS first, server pre-sorted) */}
      {snapshot.topProcesses.length > 0 && (
        <div className="border-t border-border px-3 py-2 space-y-1">
          <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
            Top processes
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
        </div>
      )}

      <div className="border-t border-border">
        <button
          type="button"
          onClick={() => {
            onClose();
            navigate("/manage/system");
          }}
          className="w-full px-3 py-2 text-left text-xs font-medium text-primary hover:bg-accent transition-colors"
        >
          Open Resources page →
        </button>
      </div>
    </div>
  );
}
