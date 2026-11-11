import type { ReactNode } from "react";

import { ShellSearchField } from "@/components/shell/ShellSearchField";

/**
 * The row over a table on the project page, drawn the way the Projects tab
 * draws its own: the shell's shared search field, then the table's filter
 * (a `SegmentedFilter`, where it has one), then the button that adds to the
 * table at the far end, where it has one. Bulk selection is not here: it is
 * the first row of the table's card (ProjectSelectionControls). This is a
 * plain row in the page's flow, never sticky and never on a band.
 */
export function ProjectListToolbar({
  search,
  filter,
  children,
}: {
  search?: { value: string; onChange: (value: string) => void; label: string };
  filter?: ReactNode;
  children?: ReactNode;
}) {
  if (!search && !filter && !children) return null;
  return (
    <div data-testid="project-list-toolbar" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      {search ? (
        <ShellSearchField
          type="search"
          value={search.value}
          onChange={search.onChange}
          placeholder={search.label}
          aria-label={search.label}
          className="w-full sm:w-72"
        />
      ) : null}
      {filter}
      {children ? <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:ml-auto">{children}</div> : null}
    </div>
  );
}
