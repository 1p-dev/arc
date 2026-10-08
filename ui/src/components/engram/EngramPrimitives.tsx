import type { ReactNode } from "react";
import { AlertTriangle, CirclePause, ShieldAlert } from "lucide-react";

import type {
  EngramCoordinatorSnapshot,
  EngramQueueItem,
  EngramRunStatus,
} from "@/gateway/engramCoordinatorApi";
import { cn } from "@/lib/utils";
import { formatEngramTime } from "@/lib/engram-format";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";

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
      <Notice role="alert" tone="danger" accent>
        <ShieldAlert aria-hidden="true" />
        <NoticeTitle>Engram is safety-locked</NoticeTitle>
        <NoticeText>
          Seven consecutive Engram runs failed. An operator must review the cause and explicitly re-enable Engram.
        </NoticeText>
        {settings.circuitDisabledReason ? (
          <p className="mt-1 break-words text-xs">{settings.circuitDisabledReason}</p>
        ) : null}
      </Notice>
    );
  }
  if (!settings.enabled) {
    return (
      <Notice role="status">
        <CirclePause aria-hidden="true" />
        <NoticeTitle>Engram is switched off</NoticeTitle>
        <NoticeText>No new sleep runs will start until an operator switches it on.</NoticeText>
      </Notice>
    );
  }
  if (pause.code === "cooldown") {
    return (
      <Notice role="alert" tone="warning" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeTitle>Safety cooldown in progress</NoticeTitle>
        <NoticeText>
          New runs are paused until {formatEngramTime(settings.cooldownUntil)}. The next run will start alone as a probation check.
        </NoticeText>
        {settings.lastFailureReason ? (
          <p className="mt-1 break-words text-xs">{settings.lastFailureReason}</p>
        ) : null}
      </Notice>
    );
  }
  if (pause.paused) {
    return (
      <Notice role="status" tone="warning" accent>
        <CirclePause aria-hidden="true" />
        <NoticeTitle>New runs are paused</NoticeTitle>
        <NoticeText>{pause.reason ?? "Engram will resume when the pause clears."}</NoticeText>
        {action ? <div className="mt-3">{action}</div> : null}
      </Notice>
    );
  }
  return null;
}
