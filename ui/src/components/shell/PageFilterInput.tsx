import { useHeaderSearch } from "@/contexts/HeaderSearchContext";
import { cn } from "@/lib/utils";
import { ShellSearchField } from "./ShellSearchField";

/**
 * The live-filter pages' input (private-repo/1p/plans/ui-shell/, B6): one component, drawn
 * by PageHeader in the page header row of every route in HEADER_SEARCH_PAGES
 * whose page has no box of its own (pageFilterFor), never a copy per page.
 * It writes HeaderSearchContext as it is typed, with no debounce and nothing
 * in the URL; each page filters its own list from the context, and
 * useShellSearch clears it on leaving the list's group. The look is the
 * launcher pill's (ShellSearchField), with the table's placeholder.
 */
export function PageFilterInput({ placeholder, className }: { placeholder: string; className?: string }) {
  const { query, setQuery } = useHeaderSearch();
  return (
    <ShellSearchField
      type="text"
      value={query}
      onChange={setQuery}
      placeholder={placeholder}
      aria-label={placeholder}
      data-page-filter-input=""
      className={cn("w-full", className)}
    />
  );
}
