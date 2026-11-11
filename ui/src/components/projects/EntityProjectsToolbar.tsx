import { SEGMENTED_ITEM_CLASS, SEGMENTED_TRACK_CLASS } from "@/components/segmented-track";
import { ShellSearchField } from "@/components/shell/ShellSearchField";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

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
        <ToggleGroup
          type="single"
          value={filter}
          onValueChange={(value) => {
            if (value) onFilterChange(value as EntityProjectsFilter);
          }}
          aria-label="Show projects"
          className={SEGMENTED_TRACK_CLASS}
        >
          {FILTERS.map(({ value, label }) => (
            <ToggleGroupItem key={value} value={value} className={SEGMENTED_ITEM_CLASS}>
              {label}
              {value !== "all" && counts ? (
                // The margin is the gap on screen (a flex row drops a lone space); the space is for the
                // segment's name, which reads "Assigned 37" and not "Assigned37".
                <>
                  {" "}
                  <span className="ml-1 tabular-nums text-muted-foreground">{counts[value]}</span>
                </>
              ) : null}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : null}
      {query.trim() ? (
        <span aria-live="polite" className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
          {resultCount} {resultCount === 1 ? "result" : "results"}
        </span>
      ) : null}
    </div>
  );
}
