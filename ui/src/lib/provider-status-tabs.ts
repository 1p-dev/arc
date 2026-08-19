import type { ProviderAlertStates } from "@/lib/provider-alert-mutes";

type ProviderStatusTabLike = {
  value: string;
  chip: { key: string };
};

const PROVIDER_STATUS_TAB_BASE_CLASS =
  "relative min-h-12 w-[4.5rem] rounded-xl bg-muted/40 px-1.5 py-1.5 text-xs shadow-none ring-1 ring-inset data-[state=active]:shadow-none";
const PROVIDER_STATUS_TAB_HEALTHY_CLASS =
  "ring-border/40 hover:bg-muted/70 hover:ring-border/70 data-[state=active]:bg-primary/10 data-[state=active]:text-foreground data-[state=active]:ring-primary/35";
/**
 * Alerts in the header's provider dropdown use a deeper red than the
 * --destructive default (which is a red-500), matching the All-projects pill
 * in the project selector. The lighter red read as pink against the popover's
 * own surface. Dark mode stays on red-400: a 700 there is unreadable.
 */
const PROVIDER_STATUS_TAB_DEGRADED_CLASS =
  "text-red-700 ring-red-700/70 hover:bg-red-700/10 hover:text-red-700 hover:ring-red-700 "
  + "data-[state=active]:bg-red-700/10 data-[state=active]:text-red-700 data-[state=active]:ring-red-700 "
  + "dark:text-red-400 dark:ring-red-400/70 dark:hover:text-red-400 dark:hover:ring-red-400 "
  + "dark:data-[state=active]:text-red-400 dark:data-[state=active]:ring-red-400";

export function firstDegradedProviderTabValue(
  tabs: readonly ProviderStatusTabLike[],
  alertStates: ProviderAlertStates,
): string | null {
  return tabs.find((tab) => Boolean(alertStates[tab.chip.key]))?.value ?? null;
}

export function providerStatusTabClassName(degraded: boolean): string {
  return `${PROVIDER_STATUS_TAB_BASE_CLASS} ${
    degraded ? PROVIDER_STATUS_TAB_DEGRADED_CLASS : PROVIDER_STATUS_TAB_HEALTHY_CLASS
  }`;
}
