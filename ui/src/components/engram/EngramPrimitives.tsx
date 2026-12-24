import { useId, type ReactNode } from "react";
import { AlertTriangle, CirclePause, ShieldAlert } from "lucide-react";

import type {
  EngramCoordinatorSnapshot,
  EngramQueueItem,
  EngramRunStatus,
} from "@/gateway/engramCoordinatorApi";
import { cn } from "@/lib/utils";
import { engramCheckWords } from "@/lib/engram-check-words";
import { formatEngramTime } from "@/lib/engram-format";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { ENGRAM_TONE_CLASSES, type EngramTone } from "./engram-tones";

/** A short state word on a tinted pill. */
export function EngramBadge({ tone, children }: { tone: EngramTone; children: ReactNode }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-semibold", ENGRAM_TONE_CLASSES[tone])}>
      {children}
    </span>
  );
}

/** Amber, because a Space pauses itself: nobody chose this state. */
export function EngramPausedBadge({ until }: { until: number }) {
  return <EngramBadge tone="warning">Paused until {formatEngramTime(until)}</EngramBadge>;
}

const STATE_PRESENTATION: Record<EngramRunStatus | EngramQueueItem["status"], { label: string; tone: EngramTone }> = {
  completed: { label: "Completed", tone: "success" },
  running: { label: "Running", tone: "info" },
  launching: { label: "Starting", tone: "info" },
  queued: { label: "Waiting", tone: "neutral" },
  partial: { label: "Partial", tone: "warning" },
  faulted: { label: "Faulted", tone: "danger" },
  failed: { label: "Failed", tone: "danger" },
  timed_out: { label: "Health reply missed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export function EngramStateBadge({
  status,
}: {
  status: EngramRunStatus | EngramQueueItem["status"];
}) {
  const presentation = STATE_PRESENTATION[status] ?? { label: String(status).replaceAll("_", " "), tone: "neutral" as const };
  return <EngramBadge tone={presentation.tone}>{presentation.label}</EngramBadge>;
}

/**
 * One section of an Engram page. Its header is the shared `SectionHeader`
 * (ui-design; operator, 2026-11-11: "engram headings are a bit small"): a real
 * h2, the count where the section is a list, and one line saying what it is.
 * Pass `count` for a list and leave it out for a form or a notice.
 */
export function EngramSection({
  title,
  description,
  count,
  action,
  children,
  className,
}: {
  title: string;
  description?: string;
  /** A list's count (`SectionCount`), shown beside the heading; left out where a count says nothing. */
  count?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={cn("space-y-4", className)}>
      <SectionHeader
        headingId={headingId}
        title={title}
        count={count}
        description={description}
        actions={action}
        testId="engram-section-header"
      />
      {children}
    </section>
  );
}

/** A Memory Space list's count: "3 Memory Spaces", or "2 of 3 Memory Spaces" when a search or the page limit shows fewer. */
export function MemorySpacesCount({ shown, total }: { shown: number; total: number }) {
  return (
    <SectionCount
      value={shown}
      total={shown === total ? undefined : total}
      label={total === 1 ? "Memory Space" : "Memory Spaces"}
    />
  );
}

/** A run list's count: "1 run", "12 runs". */
export function RunsCount({ total }: { total: number }) {
  return <SectionCount value={total} label={total === 1 ? "run" : "runs"} />;
}

/** Rows of a list while it loads, shaped like the rows that are coming (ui-design: after 300 ms, never at once). */
export function EngramRowsSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div className={SECTION_LIST_CLASS} aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className="space-y-2 px-4 py-4 sm:px-5">
          <Skeleton className="h-4 w-48 max-w-full rounded-md" />
          <Skeleton className="h-3 w-80 max-w-full rounded-md" />
        </div>
      ))}
    </div>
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
          Seven sleep runs in a row failed, so Engram stopped. Find the cause, then re-enable Engram on Settings.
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
        <NoticeText>No new sleep runs start until it is switched on in Settings.</NoticeText>
      </Notice>
    );
  }
  if (pause.code === "cooldown") {
    return (
      <Notice role="alert" tone="warning" accent>
        <AlertTriangle aria-hidden="true" />
        <NoticeTitle>Safety cooldown</NoticeTitle>
        <NoticeText>
          New runs wait until {formatEngramTime(settings.cooldownUntil)}. The next one then runs alone, as a check.
        </NoticeText>
        {settings.lastFailureReason ? (
          <p className="mt-1 break-words text-xs">{settings.lastFailureReason}</p>
        ) : null}
      </Notice>
    );
  }
  if (pause.paused && pause.check) {
    const words = engramCheckWords(pause.check);
    return (
      <Notice role="status" tone="warning" accent>
        <CirclePause aria-hidden="true" />
        <NoticeTitle>{words.title}</NoticeTitle>
        <NoticeText>{words.text}</NoticeText>
        {pause.reason ? <p className="mt-1 break-words text-xs">{pause.reason}</p> : null}
      </Notice>
    );
  }
  if (pause.paused) {
    return (
      <Notice role="status" tone="warning" accent>
        <CirclePause aria-hidden="true" />
        <NoticeTitle>New runs are paused</NoticeTitle>
        <NoticeText>{pause.reason ?? "Engram resumes when the pause clears."}</NoticeText>
        {action ? <div className="mt-3">{action}</div> : null}
      </Notice>
    );
  }
  return null;
}
