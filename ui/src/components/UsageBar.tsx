import { formatLocalDayTime, formatLocalInstant, formatTimeUntil } from "@/lib/duration";
import { useMinuteNow } from "@/hooks/useMinuteNow";
/**
 * The usage meter: one provider quota window rendered as a labelled bar.
 *
 * Shared by every surface that shows how much of a provider allowance is
 * spent -- the header usage panel (`Layout`), the composer's "/" panel
 * (`UsageCommandButton`), the model-info modal and the provider account
 * detail. Before this module those surfaces each carried their own copy, and
 * a fourth being written at the same time had already drifted to different
 * thresholds, so the same percentage would have shown in two different
 * colours depending on where you looked at it.
 *
 * The caller owns the GROUPING -- which windows to show, in what order, how
 * to mark a stale snapshot, and what to do about providers that report a
 * prepaid balance instead of a quota. This module owns exactly one window.
 */

/**
 * Fill colour by how much of the window is spent.
 *
 * This palette is USAGE semantics -- how close to a limit -- and is
 * deliberately NOT the operator-intent/automatic pair that
 * `lib/modelAvailability` owns. The two answer different questions ("how full
 * is this?" versus "who turned this off?") and happen to share the red end of
 * the ramp. Do not fold them together: a single map would have to mean both,
 * and the next palette ruling on one would silently repaint the other.
 *
 * The provider strip's tile meters read it too (private-repo/1p/plans/ui-shell/ B61), so a
 * tile and the bars in its panel never disagree.
 */
export function usageBarColor(percent: number): string {
  if (percent >= 85) return "bg-destructive";
  if (percent >= 60) return "bg-[hsl(var(--status-warn))]";
  // Below the warning band the fill is the primary, not a hue: nothing is
  // wrong yet (private-repo/1p/plans/ui-shell/ ruling 7).
  return "bg-primary";
}

/** How long until this window's allowance refreshes, e.g. "Resets in 3h".
 *
 *  The fourth copy of the duration rule, now delegating to the one owner. It
 *  used to read `Date.now()` itself, which made the label correct at first
 *  paint and stale for as long as nothing else re-rendered the bar -- a weekly
 *  window could sit on "Resets in 3d" for a day. `now` is passed in from the
 *  shared minute tick instead. */
export function formatResetTime(resetAt: number, now: number = Date.now()): string {
  const remaining = formatTimeUntil(resetAt, now);
  return remaining ? `Resets in ${remaining}` : "Now";
}

export function formatRetryTime(retryAt: number, now: number = Date.now()): string {
  const remaining = formatTimeUntil(retryAt, now);
  return remaining ? `Retry in ${remaining}` : "Now";
}

export function UsageBar({
  label,
  percent,
  resetAt,
  reads = "used",
  blocked = false,
  retryAt,
}: {
  label: string;
  /** How much of the window is used, whichever way the bar reads. */
  percent: number;
  /** Absolute instant the window rolls over, from the provider payload. */
  resetAt?: number;
  /**
   * What the figure and the fill say: what is used (the default), or what is left (Frank, 26 Nov 2026, for an
   * account held on a computer). The colour stays by what is used, so a window nearly spent is red either way.
   */
  reads?: "used" | "left";
  /** True when the provider explicitly reports this window is blocked. */
  blocked?: boolean;
  /** Earliest retry instant reported for a blocked window, when present. */
  retryAt?: number;
}) {
  const used = blocked ? 100 : Math.max(0, Math.min(100, Math.round(percent)));
  const clamped = reads === "left" ? 100 - used : used;
  const fillWidth = blocked ? 100 : clamped;
  const figure = blocked ? "Blocked" : reads === "left" ? `${clamped}% left` : `${clamped}%`;
  const said = blocked ? "blocked" : `${clamped}% ${reads}`;
  const now = useMinuteNow();
  const useRetry = blocked && retryAt != null && retryAt > 0;
  const effectiveResetAt = useRetry ? retryAt : resetAt;
  const reset =
    effectiveResetAt != null && effectiveResetAt > 0
      ? useRetry
        ? formatRetryTime(effectiveResetAt, now)
        : formatResetTime(effectiveResetAt, now)
      : undefined;
  // "How long" on the face, "when" on hover -- the second is the question you
  // ask when deciding whether to wait up for it, and it is the one a relative
  // label cannot answer.
  const resetTitle = effectiveResetAt != null && effectiveResetAt > 0 ? formatLocalInstant(effectiveResetAt) : undefined;
  // And "when" on the face too, in short: the day and time the window renews.
  // Only while there is something left to count down to.
  const resetWhen = effectiveResetAt != null && effectiveResetAt > now ? formatLocalDayTime(effectiveResetAt) : undefined;

  return (
    /* The title sits on the WHOLE meter, not just the relative-time line --
       operator: "the hover should be on the whole bar and title of the section
       - not just the date". A tooltip you have to find by aiming at four small
       words is a tooltip most people never learn exists; the thing the eye is
       already on is the bar. It is repeated on the label rather than inherited,
       because a nested element with its own title would otherwise shadow it. */
    <div title={resetTitle}>
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[13px] font-medium text-foreground" title={resetTitle}>
          {label}
        </span>
        <span
          className={
            blocked
              ? "text-[13px] font-medium tabular-nums text-red-700 dark:text-red-400"
              : "text-[13px] tabular-nums text-muted-foreground"
          }
        >
          {figure}
        </span>
      </div>
      {/* A bare div whose width encodes the number is invisible to a screen
          reader -- it reads as nothing at all, so the figure would exist only
          for sighted users. `meter` carries the value itself. */}
      <div
        // The empty groove: the hover tone in light; in dark that tone is the card's and the popover's own colour, so
        // the groove vanished and a low fill floated as a loose pill. The hairline tone shows on both there.
        className="h-2 w-full rounded-full bg-muted overflow-hidden dark:bg-input"
        title={resetTitle}
        role="meter"
        aria-label={reset ? `${label}: ${said}. ${reset}` : `${label}: ${said}`}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full rounded-full transition-[width] ${usageBarColor(used)}`}
          style={{ width: `${fillWidth}%` }}
        />
      </div>
      {/* The line is always there, at its full height, whether or not there is
          anything to say on it. A window with no reset instant used to drop it,
          which made that meter a line shorter than its neighbours and moved
          everything below it when the payload filled in (operator, 2026-09-18:
          "a fixed size height for each row - so when some info is missing the
          layout doesn't change"). */}
      <div
        data-usage-reset-line
        className="mt-1.5 min-h-4 text-xs text-muted-foreground/60"
        title={resetTitle}
      >
        {reset}
        {reset && resetWhen ? ` (${resetWhen})` : null}
      </div>
    </div>
  );
}
