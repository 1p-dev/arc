import { Bot } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@/components/ui/button";
import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";
import { formatEngramRelative, formatEngramTime } from "@/lib/engram-format";
import { cn } from "@/lib/utils";
import { ENGRAM_ACTION_BUTTON_CLASS } from "./engram-classes";
import { EngramSection } from "./EngramPrimitives";
import { ENGRAM_DOT_CLASSES, engramCoordinatorState } from "./engram-tones";

function Stat({ label, value, detail, attention }: { label: string; value: string; detail: string; attention?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "mt-0.5 text-2xl font-semibold tabular-nums",
          attention ? "text-[hsl(var(--tone-danger-fg))]" : "text-foreground",
        )}
      >
        {value}
      </dd>
      <dd className="mt-0.5 text-xs text-muted-foreground">{detail}</dd>
    </div>
  );
}

/** After a failed check, the try the banner names, not the earliest time one may start. */
function nextCheck({ pause: { check }, nextScanAt }: EngramCoordinatorSnapshot): { value: string; detail: string } {
  const at = check ? check.nextTryAt : nextScanAt;
  // A try that runs has reached its time, if it had one.
  if (check?.running && (at === null || at <= Date.now())) return { value: "Now", detail: "Checking again" };
  if (check && at === null) return { value: "Not planned", detail: "No check is scheduled" };
  return { value: formatEngramRelative(at), detail: at === null ? "Waiting for Engram" : formatEngramTime(at) };
}

/**
 * Overview's status: whether Engram is running, what is sleeping and waiting,
 * the failures in a row against the seven that lock it, and its next check;
 * then its fixed health checks and where its model is chosen. It reports and
 * changes nothing: recovery is on Settings.
 */
export function EngramStatusSection({ snapshot }: { snapshot: EngramCoordinatorSnapshot }) {
  const { settings } = snapshot;
  const state = engramCoordinatorState(snapshot);
  const failures = settings.consecutiveFailures;
  return (
    <EngramSection title="Status">
      <div className="rounded-xl bg-card shadow-surface" data-engram-status>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3.5 text-sm sm:px-5">
          <span className="inline-flex items-center gap-2 font-medium text-foreground">
            <span aria-hidden="true" className={cn("h-2 w-2 rounded-full [corner-shape:round]", ENGRAM_DOT_CLASSES[state.tone])} />
            {state.label}
          </span>
          <span className="text-muted-foreground">
            Checks every Memory Space every {settings.scanIntervalSeconds.toLocaleString()} seconds
          </span>
        </p>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-5 border-t border-border px-4 py-4 sm:px-5 lg:grid-cols-4">
          <Stat
            label="Sleeping now"
            value={snapshot.activeCount.toLocaleString()}
            detail={
              settings.probationAfterAt !== null
                ? `One at a time while on probation (limit ${settings.maxConcurrent})`
                : `Up to ${settings.maxConcurrent} at once`
            }
          />
          <Stat label="Waiting" value={snapshot.queuedCount.toLocaleString()} detail="Start as a slot frees" />
          <Stat
            label="Failures in a row"
            value={failures.toLocaleString()}
            detail={
              failures === 0
                ? "Seven in a row lock Engram"
                : failures >= 7
                  ? "Seven in a row locked Engram"
                  : `${failures} of the seven that lock Engram`
            }
            attention={failures > 0}
          />
          <Stat label="Next check" {...nextCheck(snapshot)} />
        </dl>
        <div className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <p className="text-xs text-muted-foreground">
            A running sleep is asked how it is every {settings.healthCheckIntervalMinutes} minutes and has{" "}
            {settings.healthReplyMinutes} minutes to reply. Engram's model is chosen on its agent page.
          </p>
          <Button asChild type="button" size="sm" variant="outline" className={cn(ENGRAM_ACTION_BUTTON_CLASS, "shrink-0")}>
            <Link to="/agents/engram">
              <Bot aria-hidden="true" className="h-4 w-4" />
              Engram agent
            </Link>
          </Button>
        </div>
      </div>
    </EngramSection>
  );
}
