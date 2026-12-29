import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, MessageSquare } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import { ExpandingBody } from "@/components/ui/ExpandingBody";
import type { EngramRun } from "@/gateway/engramCoordinatorApi";
import { formatEngramDuration, formatEngramMilliseconds, formatEngramQueueReason, formatEngramTime } from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import {
  ENGRAM_ACTION_BUTTON_CLASS,
  ENGRAM_META_CLASS,
  ENGRAM_NAME_LINK_CLASS,
  ENGRAM_ROW_CLASS,
} from "./engram-classes";
import { EngramStateBadge } from "./EngramPrimitives";

function sessionPath(sessionKey: string): string | null {
  const parts = sessionKey.split(":").filter(Boolean);
  return parts[0] === "agent" && parts.length >= 3
    ? `/chat/${parts.map(encodeURIComponent).join("/")}`
    : null;
}

function DetailBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="min-w-0">
      <h4 className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
        {label}
      </h4>
      {children}
    </section>
  );
}

function ExactItemList({ label, items }: { label: string; items: string[] | null }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] font-medium text-muted-foreground">{label}</p>
      {items === null ? (
        <p className="mt-0.5 text-xs text-muted-foreground">Not recorded</p>
      ) : items.length === 0 ? (
        <p className="mt-0.5 text-xs text-muted-foreground">None</p>
      ) : (
        <ul className="mt-1 divide-y divide-border text-xs text-foreground">
          {items.map((item, index) => (
            <li key={`${item}:${index}`} className="break-all py-1 font-mono text-[10px]">
              {item}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function cleanupState(run: EngramRun): { before: string; after: string; result: string } {
  return {
    before: run.cleanupPendingBefore ? "Required" : "Not required",
    after:
      run.cleanupPendingAfter === null
        ? "Not recorded"
        : run.cleanupPendingAfter
          ? "Still pending"
          : "Cleared",
    result:
      run.cleanupCompleted === null
        ? run.cleanupPendingBefore
          ? "Not recorded"
          : "Not requested"
        : run.cleanupCompleted
          ? "Completed"
          : "Incomplete",
  };
}

const FACTS_CLASS = "grid grid-cols-[minmax(0,110px)_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs";

/** An opened run: exactly what it admitted, cleared and left, its cleanup, and the fault as the coordinator classed it. */
function RunDetails({ run, id }: { run: EngramRun; id: string }) {
  const cleanup = cleanupState(run);
  const hasStructuredFault =
    run.failureScope !== null ||
    run.failurePermanence !== null ||
    run.failureCategory !== null ||
    run.failureCode !== null;

  return (
    <div
      id={id}
      className="grid gap-4 rounded-lg bg-background p-4 shadow-[inset_0_0_0_1px_hsl(var(--border))] lg:grid-cols-2"
    >
      <div className="min-w-0 space-y-4">
        <DetailBlock label="Inbox">
          <div className="grid gap-3 sm:grid-cols-3">
            <ExactItemList label="Admitted" items={run.inboxItemsAdmitted} />
            <ExactItemList label="Cleared" items={run.inboxItemsCleared} />
            <ExactItemList label="Remaining" items={run.inboxItemsRemaining} />
          </div>
        </DetailBlock>
        <DetailBlock label="Organise once">
          <div className="grid gap-3 sm:grid-cols-2">
            <ExactItemList label="Admitted" items={run.organizeOnceItemsAdmitted} />
            <ExactItemList label="Cleared" items={run.organizeOnceItemsCleared} />
          </div>
        </DetailBlock>
      </div>
      <div className="min-w-0 space-y-4">
        <DetailBlock label="Cleanup">
          <dl className={FACTS_CLASS}>
            <dt className="text-muted-foreground">Before run</dt>
            <dd className="text-foreground">{cleanup.before}</dd>
            <dt className="text-muted-foreground">After run</dt>
            <dd className="text-foreground">{cleanup.after}</dd>
            <dt className="text-muted-foreground">Result</dt>
            <dd className="text-foreground">{cleanup.result}</dd>
          </dl>
        </DetailBlock>
        <DetailBlock label="Structured fault">
          {hasStructuredFault ? (
            <dl className={FACTS_CLASS}>
              <dt className="text-muted-foreground">Scope</dt>
              <dd className="break-words text-foreground">{run.failureScope ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Permanence</dt>
              <dd className="break-words text-foreground">{run.failurePermanence ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Category</dt>
              <dd className="break-words text-foreground">{run.failureCategory ?? "Not recorded"}</dd>
              <dt className="text-muted-foreground">Code</dt>
              <dd className="break-all font-mono text-[10px] text-foreground">
                {run.failureCode ?? "Not recorded"}
              </dd>
            </dl>
          ) : (
            <p className="text-xs text-muted-foreground">No structured fault recorded.</p>
          )}
        </DetailBlock>
      </div>
    </div>
  );
}

/**
 * One sleep run: the opener, the Memory Space and the result, the recorded
 * error, when it started, how long it took, the pending work before and
 * after and why it ran; its chat at the right (under it on a phone).
 */
export function EngramRunRow({
  run,
  title,
  expanded,
  onToggle,
}: {
  run: EngramRun;
  /** The Memory Space's title where the page knows it. */
  title: string | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const chatPath = sessionPath(run.sessionKey);
  const detailsId = `engram-run-details-${encodeURIComponent(run.id)}`;
  const name = title ?? run.slug;
  return (
    <article
      data-engram-run={run.id}
      className={cn(ENGRAM_ROW_CLASS, "[content-visibility:auto] [contain-intrinsic-size:84px]")}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-3 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center">
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="-ml-2 h-11 w-11 sm:h-8 sm:w-8"
          aria-label={`${expanded ? "Hide" : "Show"} details for ${run.slug}`}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={onToggle}
        >
          {expanded ? <ChevronDown aria-hidden="true" className="h-4 w-4" /> : <ChevronRight aria-hidden="true" className="h-4 w-4" />}
        </Button>
        <div className="min-w-0 space-y-1 pt-2.5 sm:pt-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Link to={`/manage/memories/${encodeURIComponent(run.slug)}`} className={ENGRAM_NAME_LINK_CLASS} title={run.slug}>
              {name}
            </Link>
            <EngramStateBadge status={run.status} />
          </div>
          {run.error ? <p className="break-words text-xs text-destructive">{run.error}</p> : null}
          <p className={ENGRAM_META_CLASS}>
            <span title={formatEngramTime(run.startedAt)}>Started {formatEngramTime(run.startedAt)}</span>
            <span className="tabular-nums">
              {run.status === "running" ? "Running for" : "Took"}{" "}
              {run.durationMs === null
                ? formatEngramDuration(run.startedAt, run.finishedAt)
                : formatEngramMilliseconds(run.durationMs)}
            </span>
            <span className="tabular-nums">
              Pending {run.pendingBefore} → {run.pendingAfter ?? "…"}
            </span>
            <span>
              {run.triggerKind === "manual" ? "Manual" : "Automatic"} · {formatEngramQueueReason(run.reason)}
            </span>
          </p>
        </div>
        <div className="col-start-2 sm:col-start-auto">
          {chatPath ? (
            <Button asChild type="button" size="sm" variant="outline" className={cn(ENGRAM_ACTION_BUTTON_CLASS, "w-full sm:w-auto")}>
              <Link to={chatPath} aria-label={`Open the chat of this ${name} run`}>
                <MessageSquare aria-hidden="true" className="h-4 w-4" />
                Open chat
              </Link>
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">No chat</span>
          )}
        </div>
      </div>
      <ExpandingBody open={expanded} className="pt-3">
        <RunDetails run={run} id={detailsId} />
      </ExpandingBody>
    </article>
  );
}
