import { cn } from "@/lib/utils";
import { INBOX_LIST_PRESETS, type InboxListPreset } from "@/lib/inbox-classification";
import type { InboxFacetCounts } from "@/gateway/jobsApi";

export type InboxListFiltersProps = {
  value: string;
  onChange: (presetId: string) => void;
  counts?: InboxFacetCounts | null;
  /** Optional extra presets appended after the built-in list (e.g. Step 5 "Waiting on others"). */
  extraPresets?: readonly InboxListPreset[];
  /** Compact density for the bell popover and mobile sheet; comfortable for Admin > Alerts. */
  density?: "compact" | "comfortable";
  testId?: string;
  className?: string;
};

function countForPreset(preset: InboxListPreset, counts?: InboxFacetCounts | null): number | undefined {
  if (!counts) return undefined;
  if (preset.id === "all") return counts.presets.all ?? counts.total;
  const presetMap = counts.presets as Record<string, number | undefined>;
  if (typeof presetMap[preset.id] === "number") {
    return presetMap[preset.id];
  }
  if (preset.facetTag && typeof counts.tags[preset.facetTag] === "number") {
    return counts.tags[preset.facetTag];
  }
  return undefined;
}

/**
 * Reusable tag-preset filter bar for inbox views (Bell, Mobile BellSheet,
 * Admin > Alerts Waiting for you & History). Shows indexed server counts when available.
 */
export function InboxListFilters({
  value,
  onChange,
  counts,
  extraPresets,
  density = "comfortable",
  testId = "inbox-list-filters",
  className,
}: InboxListFiltersProps) {
  const presets = extraPresets?.length ? [...INBOX_LIST_PRESETS, ...extraPresets] : INBOX_LIST_PRESETS;
  const compact = density === "compact";

  return (
    <div
      role="tablist"
      aria-label="Filter inbox items"
      data-testid={testId}
      className={cn(
        "flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        compact ? "px-3 py-2 border-b border-border bg-muted/10" : "flex-wrap",
        className,
      )}
    >
      {presets.map((preset) => {
        const active = value === preset.id;
        const count = countForPreset(preset, counts);
        return (
          <button
            key={preset.id}
            type="button"
            role="tab"
            aria-selected={active}
            data-inbox-filter={preset.id}
            onClick={() => onChange(preset.id)}
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compact ? "px-2.5 py-1 text-[11px]" : "px-3 py-1.5 text-xs",
              active
                ? "bg-primary text-primary-foreground"
                : "border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <span>{preset.label}</span>
            {typeof count === "number" ? (
              <span
                data-inbox-filter-count={preset.id}
                className={cn(
                  "tabular-nums",
                  active ? "text-primary-foreground/90" : "text-muted-foreground",
                )}
              >
                {count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
