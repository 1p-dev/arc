// The Scheduled pages' shared pieces: the surface card, the quiet group label,
// the strip of recent runs, the state words and icons, and the page clock.
//
// They follow the Dashboard's list (components/dashboard/RunTable.tsx) in
// chrome, tones and words: the borderless card on the surface tier, the
// opaque heading and group fills and row hover (run-table-grid.ts), quiet
// dividers, and nothing translucent under text (private-repo/1p/plans/ui-shell/ ruling 4).
// The tones of the bar segments are the Dashboard's.

import type { ReactNode } from "react";
import { CalendarClock, ChevronDown, Loader2, Timer } from "lucide-react";

import { RunBusyDot } from "@/components/dashboard/RunTable";
import type { RunOutcome, RunTone } from "@/components/dashboard/run-rows";
import { cn } from "@/lib/utils";
import { describeOutcomes } from "./scheduled-model";
import { SCHEDULED_GROUP_FILL, STATUS_ICON, STATUS_TEXT } from "./scheduled-styles";

/** The Dashboard's segment tones, plus the empty slot of a run not yet made. */
const SLOT_TONE: Record<RunOutcome | "empty", string> = {
  done: "bg-[hsl(var(--status-done))]",
  failed: "bg-[hsl(var(--tone-danger))]",
  stopped: "bg-muted-foreground/50",
  skipped: "bg-muted-foreground/30",
  empty: "bg-muted",
};

/**
 * A job's recent runs as a strip of fixed slots, oldest on the left and the
 * latest on the right; slots for runs that have not happened stay empty, so
 * one run is one slot rather than a full bar. Still: nothing moves.
 */
export function RunStrip({
  outcomes,
  slots = 12,
  label,
  className,
}: {
  outcomes: RunOutcome[];
  slots?: number;
  label: string;
  className?: string;
}) {
  const shown = outcomes.slice(-slots);
  const empty = Math.max(0, slots - shown.length);
  return (
    <div
      role="img"
      aria-label={`${label}: ${describeOutcomes(shown)}`}
      className={cn("flex h-1.5 gap-0.5", className)}
    >
      {Array.from({ length: empty }, (_, index) => (
        <span key={`empty-${index}`} data-slot="empty" className={cn("flex-1 rounded-sm", SLOT_TONE.empty)} />
      ))}
      {shown.map((outcome, index) => (
        <span key={index} data-slot={outcome} className={cn("flex-1 rounded-sm", SLOT_TONE[outcome])} />
      ))}
    </div>
  );
}

/** The state word with its icon (or pulsing dot while busy with no total), in the state's colour. */
export function StatusWord({
  tone,
  busy = false,
  children,
  className,
}: {
  tone: RunTone;
  busy?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const Icon = STATUS_ICON[tone];
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap font-semibold tabular-nums",
        busy ? "gap-1.5" : "gap-1",
        STATUS_TEXT[tone],
        className,
      )}
    >
      {busy ? <RunBusyDot /> : Icon ? <Icon aria-hidden className="h-3 w-3" /> : null}
      {children}
    </span>
  );
}

/** The scheduled kind's tile, as the Dashboard draws it; grey while paused. */
export function ScheduledTile({ timer = false, paused = false }: { timer?: boolean; paused?: boolean }) {
  const Icon = timer ? Timer : CalendarClock;
  return (
    <span
      className={cn(
        "flex h-8 w-8 items-center justify-center rounded-[10px]",
        paused ? "bg-muted text-muted-foreground" : "bg-[hsl(var(--cron)/0.12)] text-[hsl(var(--cron))]",
      )}
    >
      <Icon aria-hidden className="h-4 w-4" />
    </span>
  );
}

/** A quiet label that starts a group inside a list; with `onToggle` it folds the group. */
export function ScheduledGroupRow({
  label,
  count,
  meta,
  expanded,
  onToggle,
}: {
  label: string;
  count?: number;
  meta?: ReactNode;
  expanded?: boolean;
  onToggle?: () => void;
}) {
  const body = (
    <>
      <span className="font-semibold text-foreground">{label}</span>
      {count != null ? <span className="tabular-nums text-muted-foreground">{count}</span> : null}
      {meta ? <span className="min-w-0 truncate text-muted-foreground">{meta}</span> : null}
      {onToggle ? (
        <ChevronDown
          aria-hidden
          className={cn("h-3.5 w-3.5 self-center text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", !expanded && "-rotate-90")}
        />
      ) : null}
    </>
  );
  return (
    <li className={cn(SCHEDULED_GROUP_FILL, "border-t border-border px-4 py-1.5 text-xs first:border-t-0")}>
      {onToggle ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={onToggle}
          className="-mx-1.5 inline-flex items-baseline gap-2 rounded-md px-1.5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {body}
        </button>
      ) : (
        <div className="flex items-baseline gap-2">{body}</div>
      )}
    </li>
  );
}

export function ScheduledEmptyRow({ children, loading = false }: { children: ReactNode; loading?: boolean }) {
  return (
    <li className="border-t border-border px-4 py-7 text-center text-sm text-muted-foreground first:border-t-0">
      {loading ? <Loader2 aria-hidden className="mr-2 inline h-4 w-4 animate-spin align-[-3px]" /> : null}
      {children}
    </li>
  );
}
