import type { ReactNode } from "react";
import { AlertTriangle, CirclePause, ShieldAlert } from "lucide-react";

import type {
  EngramCoordinatorSnapshot,
  EngramQueueItem,
  EngramRunStatus,
} from "@/gateway/engramCoordinatorApi";
import { cn } from "@/lib/utils";
import { formatEngramTime } from "@/lib/engram-format";

/** Amber, because a Space pauses itself: nobody chose this state. */
export function EngramPausedBadge({ until }: { until: number }) {
  return (
    <span className="inline-flex rounded-full bg-[hsl(var(--status-warn)/0.12)] px-2 py-0.5 text-[10px] font-semibold text-[hsl(var(--status-warn))]">
      Paused until {formatEngramTime(until)}
    </span>
  );
}

export function EngramStateBadge({
  status,
}: {
  status: EngramRunStatus | EngramQueueItem["status"];
}) {
  const tone = status === "completed"
    ? "bg-[hsl(var(--status-done)/0.12)] text-[hsl(var(--status-done))]"
    : status === "running" || status === "launching"
      ? "bg-[hsl(var(--status-running)/0.12)] text-[hsl(var(--status-running))]"
      : status === "queued" || status === "partial"
        ? "bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]"
        : status === "cancelled"
          ? "bg-muted text-muted-foreground"
          : "bg-destructive/10 text-destructive";
  const label = status === "timed_out" ? "health reply missed" : status.replaceAll("_", " ");
  return (
    <span className={cn("inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize", tone)}>
      {label}
    </span>
  );
}

export function EngramSection({
  title,
  description,
  action,
  children,
  className,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("overflow-hidden", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">{title}</h2>
          {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function EngramPauseBanner({
  snapshot,
  action,
}: {
  snapshot: EngramCoordinatorSnapshot;
  action?: ReactNode;
}) {
  const { settings, pause } = snapshot;
  const circuitDisabled = settings.circuitDisabledAt !== null;
  if (circuitDisabled) {
    return (
      <div role="alert" className="flex gap-3 rounded-xl border-l-4 border-l-destructive border-y border-r border-destructive/30 bg-destructive/10 px-4 py-3">
        <ShieldAlert aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Engram is safety-locked</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Seven consecutive Engram runs failed. An operator must review the cause and explicitly re-enable Engram.
          </p>
          {settings.circuitDisabledReason ? (
            <p className="mt-1 break-words text-xs text-destructive">{settings.circuitDisabledReason}</p>
          ) : null}
        </div>
      </div>
    );
  }
  if (!settings.enabled) {
    return (
      <div role="status" className="flex gap-3 rounded-xl border-l-4 border-l-muted-foreground border-y border-r border-border bg-muted/50 px-4 py-3">
        <CirclePause aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-muted-foreground" />
        <div>
          <p className="text-sm font-semibold text-foreground">Engram is switched off</p>
          <p className="mt-0.5 text-xs text-muted-foreground">No new sleep runs will start until an operator switches it on.</p>
        </div>
      </div>
    );
  }
  if (pause.code === "cooldown") {
    return (
      <div role="alert" className="flex gap-3 rounded-xl border-l-4 border-l-amber-400 border-y border-r border-amber-500/30 bg-amber-500/10 px-4 py-3">
        <AlertTriangle aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground">Safety cooldown in progress</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            New runs are paused until {formatEngramTime(settings.cooldownUntil)}. The next run will start alone as a probation check.
          </p>
          {settings.lastFailureReason ? (
            <p className="mt-1 break-words text-xs text-amber-800 dark:text-amber-300">{settings.lastFailureReason}</p>
          ) : null}
        </div>
      </div>
    );
  }
  if (pause.paused) {
    return (
      <div role="status" className="flex gap-3 rounded-xl border-l-4 border-l-amber-400 border-y border-r border-amber-500/30 bg-amber-500/10 px-4 py-3">
        <CirclePause aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-foreground">New runs are paused</p>
          <p className="mt-0.5 text-xs text-muted-foreground">{pause.reason ?? "Engram will resume when the pause clears."}</p>
          {action ? <div className="mt-3">{action}</div> : null}
        </div>
      </div>
    );
  }
  return null;
}
