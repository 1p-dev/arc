import type { ProviderAlertStates } from "@/lib/provider-alert-mutes";

type ProviderStatusTabLike = {
  value: string;
  chip: { key: string };
};

/**
 * The provider strip's tiles (private-repo/1p/plans/ui-shell/ B61): the demo's segmented
 * control (.segctl in shell-mock.html) at tile size. Tiles are flat on the
 * track's sidebar tone, with no border and no ring; the selected one lifts as
 * a surface card on the surface tier. That is the strip's only shadow, so the
 * shadow means "selected" and decorates nothing. Hover is a flat tone step
 * that never looks like the card: the hover tone in light (darker than the
 * track), the page tone in dark (a step between the track and the card).
 * Focus is the house double ring: 1px of the track's tone, then 2px of ring.
 * Each tile is a snap point (snap-start), so a scrolled strip rests with a
 * whole tile at its leading edge. On a track too narrow for every tile the
 * strip overrides the 96px basis inline, so the tiles fill it in whole tiles
 * (fitTilesToTrack in ProviderStatusIndicator.tsx). A tile never shrinks
 * below that basis; its name is cut with an ellipsis instead (min-w-0).
 */
const PROVIDER_STATUS_TAB_BASE_CLASS =
  "group/tile relative flex h-16 snap-start flex-col items-center justify-center gap-1 "
  + "rounded-[9px] text-xs font-normal transition-[background-color,box-shadow] duration-150 "
  + "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-sidebar";
const PROVIDER_STATUS_TAB_DEFAULT_WIDTH_CLASS = "flex-[1_0_96px] min-w-0 px-2";
/** Named tabs widen naturally to fit the operator's full name without truncating it. */
const PROVIDER_STATUS_TAB_WIDE_WIDTH_CLASS = "flex-[1_0_auto] min-w-[96px] px-2.5";
const PROVIDER_STATUS_TAB_REST_CLASS = "bg-transparent hover:bg-accent dark:hover:bg-background";
const PROVIDER_STATUS_TAB_SELECTED_CLASS = "bg-card shadow-surface";
const PROVIDER_STATUS_TAB_HEALTHY_CLASS = "text-foreground";
/**
 * Alerts in the header's provider dropdown use a deeper red than the
 * --destructive default (which is a red-500), matching the All-projects pill
 * in the project selector. The lighter red read as pink against the popover's
 * own surface. Dark mode stays on red-400: a 700 there is unreadable.
 *
 * The red is the text alone (B61): no ring, no tint, no fill. The value takes
 * it (the name and the small line under the value set their own tones); the
 * meter's bar from 85% is the destructive fill it is in the panel's own bars.
 */
const PROVIDER_STATUS_TAB_DEGRADED_CLASS = "text-red-700 dark:text-red-400";

export function firstDegradedProviderTabValue(
  tabs: readonly ProviderStatusTabLike[],
  alertStates: ProviderAlertStates,
): string | null {
  return tabs.find((tab) => Boolean(alertStates[tab.chip.key]))?.value ?? null;
}

/**
 * A tile's classes. `degraded` is a current alert, read from the raw alert
 * states and never from the mutes, so a seen or muted alert stays red.
 * `selected` is the strip's active tab, the same value Radix renders as
 * data-state, passed in so nothing hangs on the order of data-state variants.
 */
export function providerStatusTabClassName({
  degraded,
  selected,
  wide = false,
}: {
  degraded: boolean;
  selected: boolean;
  wide?: boolean;
}): string {
  return [
    PROVIDER_STATUS_TAB_BASE_CLASS,
    wide ? PROVIDER_STATUS_TAB_WIDE_WIDTH_CLASS : PROVIDER_STATUS_TAB_DEFAULT_WIDTH_CLASS,
    degraded ? PROVIDER_STATUS_TAB_DEGRADED_CLASS : PROVIDER_STATUS_TAB_HEALTHY_CLASS,
    selected ? PROVIDER_STATUS_TAB_SELECTED_CLASS : PROVIDER_STATUS_TAB_REST_CLASS,
  ].join(" ");
}
