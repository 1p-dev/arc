import { X } from "lucide-react";
import type { ReactNode } from "react";
import { QUICK_FILTERS, quickFilterOf, type QuickFilter, type SidebarFilter } from "@/lib/sidebarFilter";
import { cn } from "@/lib/utils";

const CHIP = "relative flex h-7 items-center whitespace-nowrap rounded-[8px] text-xs font-medium max-md:h-8";
const RING = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring";
/** A finger's reach: the room above and below the row, and half of the gap to the next chip. */
const REACH = "absolute -inset-x-[2.5px] -bottom-1.5 -top-2 hidden [@media(pointer:coarse)]:block";

function Chip({ chosen, disabled, onPress, children }: { chosen: boolean; disabled: boolean; onPress: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      data-sidebar-quick-filter
      aria-pressed={chosen}
      disabled={disabled}
      onClick={onPress}
      className={cn(
        CHIP, RING, "shrink-0 px-2.5 transition-colors disabled:cursor-default max-md:px-[9px]",
        chosen
          ? "bg-primary text-primary-foreground focus-visible:ring-primary-foreground"
          : "bg-sidebar-accent text-sidebar-foreground hover:bg-sidebar-primary disabled:text-muted-foreground disabled:hover:bg-sidebar-accent",
      )}
    >
      <span aria-hidden="true" className={REACH} />
      {children}
    </button>
  );
}

export interface SidebarQuickFiltersProps {
  filter: SidebarFilter;
  onFilter: (next: SidebarFilter) => void;
  /** Unread chats among My chats, within the picked agent; null while not known. */
  unread: number | null;
  /** The picked agent's name; null under All agents. */
  agentName: string | null;
  /** Back to All agents, the filter as it is. */
  onDropAgent: () => void;
  /** While chats are being selected: another view would drop the selection. */
  disabled?: boolean;
}

/**
 * The row under the search box: a picked agent with its ×, then the three filters most people need. At most one filter
 * is dark, and none when the menu has set something they can't say. While somebody searches (`searching`) only the agent
 * stays, since the search looks through every chat but does keep to a picked agent.
 *
 * The agent's name is all that gives way. Only where there is no room left for it, in a list dragged to its narrowest,
 * does the row take a second line, so that no filter is ever cut.
 */
export function SidebarQuickFilters({ filter, onFilter, unread, agentName, onDropAgent, disabled = false, searching = false }: SidebarQuickFiltersProps & { searching?: boolean }) {
  if (searching && agentName === null) return null;
  const chosen = quickFilterOf(filter);
  const chip = (quick: QuickFilter, label: ReactNode) => (
    <Chip chosen={chosen === quick} disabled={disabled} onPress={() => onFilter(QUICK_FILTERS[quick])}>{label}</Chip>
  );
  return (
    <div data-sidebar-quick-filters role="group" aria-label="Filter chats" className="flex flex-wrap items-center gap-1.5 px-2 pb-0.5 pt-2 max-md:gap-[5px]">
      {agentName !== null ? (
        <span data-sidebar-agent-chip className={cn(CHIP, "min-w-0 max-w-max flex-[1_1_64px] gap-[3px] border border-input bg-card pl-2.5 pr-[5px] text-foreground max-md:pl-[9px]")}>
          <span title={agentName} className="min-w-0 truncate">{agentName}</span>
          <button
            type="button"
            aria-label={`Show all agents, not only ${agentName}`}
            disabled={disabled}
            onClick={onDropAgent}
            className={cn("relative flex h-[18px] w-3.5 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground transition-colors hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground", RING)}
          >
            <span aria-hidden="true" className="absolute -inset-y-3 -left-6 -right-2 hidden [@media(pointer:coarse)]:block" />
            <X className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
          </button>
        </span>
      ) : null}
      {searching ? null : (
        <>
          {chip("mine", "My chats")}
          {chip("unread", unread ? <>Unread{" "}<span className="ml-1 tabular-nums">{unread}</span></> : "Unread")}
          {chip("all", "All")}
        </>
      )}
    </div>
  );
}
