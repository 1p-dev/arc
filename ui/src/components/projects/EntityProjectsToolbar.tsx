import { SegmentedFilter } from "@/components/SegmentedFilter";
import { ShellSearchField } from "@/components/shell/ShellSearchField";

export type EntityProjectsFilter = "all" | "assigned" | "unassigned";

const FILTERS: ReadonlyArray<{ value: EntityProjectsFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "assigned", label: "Assigned" },
  { value: "unassigned", label: "Not assigned" },
];

/**
 * The row over a long project list: the shared search field, then the
 * assigned filter as the segmented control with each side's count on it, the
 * way the agent's Skills tab counts its tiers. While a search is typed, the
 * number of rows it leaves follows the controls.
 */
export function EntityProjectsToolbar({
  query,
  onQueryChange,
  filter,
  onFilterChange,
  counts,
  resultCount,
}: {
  query: string;
  onQueryChange: (query: string) => void;
  /** Left out where there is one project to choose rather than a set to tick. */
  filter?: EntityProjectsFilter;
  onFilterChange?: (filter: EntityProjectsFilter) => void;
  counts?: { assigned: number; unassigned: number };
  resultCount: number;
}) {
  return (
    <div data-testid="entity-projects-toolbar" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <ShellSearchField
        type="search"
        value={query}
        onChange={onQueryChange}
        placeholder="Search projects"
        aria-label="Search projects"
        className="w-full sm:w-72"
      />
      {filter && onFilterChange ? (
        <SegmentedFilter
          value={filter}
          onChange={onFilterChange}
          label="Show projects"
          options={FILTERS.map(({ value, label }) => ({
            value,
            label,
            count: value !== "all" && counts ? counts[value] : undefined,
          }))}
        />
      ) : null}
      {query.trim() ? (
        <span aria-live="polite" className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
          {resultCount} {resultCount === 1 ? "result" : "results"}
        </span>
      ) : null}
    </div>
  );
}
