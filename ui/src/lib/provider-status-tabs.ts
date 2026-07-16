import type { ProviderAlertStates } from "@/lib/provider-alert-mutes";

type ProviderStatusTabLike = {
  value: string;
  chip: { key: string };
};

const PROVIDER_STATUS_TAB_BASE_CLASS =
  "relative min-h-12 w-[4.5rem] rounded-xl bg-muted/40 px-1.5 py-1.5 text-xs shadow-none ring-1 ring-inset data-[state=active]:shadow-none";
const PROVIDER_STATUS_TAB_HEALTHY_CLASS =
  "ring-border/40 hover:bg-muted/70 hover:ring-border/70 data-[state=active]:bg-primary/10 data-[state=active]:text-foreground data-[state=active]:ring-primary/35";
const PROVIDER_STATUS_TAB_DEGRADED_CLASS =
  "text-destructive ring-destructive/70 hover:bg-destructive/10 hover:text-destructive hover:ring-destructive data-[state=active]:bg-destructive/10 data-[state=active]:text-destructive data-[state=active]:ring-destructive";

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
