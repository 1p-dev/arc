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
 */
function usageBarColor(percent: number): string {
  if (percent >= 85) return "bg-destructive";
  if (percent >= 60) return "bg-[hsl(var(--status-warn))]";
  return "bg-blue-500";
}

/** How long until this window's allowance refreshes, e.g. "Resets in 3h". */
export function formatResetTime(resetAt: number): string {
  const now = Date.now();
  const diffMs = resetAt - now;
  if (diffMs <= 0) return "Now";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `Resets in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Resets in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `Resets in ${days}d`;
}

export function UsageBar({
  label,
  percent,
  resetAt,
}: {
  label: string;
  percent: number;
  resetAt?: number;
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const reset = resetAt != null && resetAt > 0 ? formatResetTime(resetAt) : undefined;

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <span className="text-xs tabular-nums text-muted-foreground">{clamped}%</span>
      </div>
      {/* A bare div whose width encodes the number is invisible to a screen
          reader -- it reads as nothing at all, so the figure would exist only
          for sighted users. `meter` carries the value itself. */}
      <div
        className="h-1.5 w-full rounded-full bg-muted overflow-hidden"
        role="meter"
        aria-label={reset ? `${label}: ${clamped}% used. ${reset}` : `${label}: ${clamped}% used`}
        aria-valuenow={clamped}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className={`h-full rounded-full transition-[width] ${usageBarColor(clamped)}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
      {reset && <div className="text-[10px] text-muted-foreground/60 mt-0.5">{reset}</div>}
    </div>
  );
}
