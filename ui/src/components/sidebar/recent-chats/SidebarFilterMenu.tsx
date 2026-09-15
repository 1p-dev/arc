import { useState } from "react";
import { Settings2 } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  CHATS_FILTER_LABELS,
  CHATS_FILTER_ORDER,
  DEFAULT_SIDEBAR_FILTER,
  isDefaultSidebarFilter,
  isStatusAxisDisabled,
  sidebarFilterSummary,
  STATUS_FILTER_LABELS,
  type ChatsFilter,
  type SidebarFilter,
  type StatusFilter,
} from "@/lib/sidebarFilter";
import { cn } from "@/lib/utils";

/**
 * Every filter the chat list has, behind one cog.
 *
 * The header used to carry two plain-text controls side by side. Three inline
 * labels read as a run of words rather than a control, so the operator moved
 * the lot into a menu: the header now shows the cog and nothing else.
 *
 * Choosing All in Chats greys the Status group rather than hiding it. All means
 * no filtering at all, and an option that vanishes reads as a bug while one
 * that greys reads as a consequence.
 */

const STATUS_ORDER: readonly StatusFilter[] = ["any", "unread", "read"];

function Pill({
  active,
  disabled,
  label,
  onSelect,
}: {
  active: boolean;
  disabled?: boolean;
  label: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "rounded-full px-2.5 py-1 text-[12px] font-normal whitespace-nowrap transition-colors",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        active ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:text-foreground",
        disabled && "pointer-events-none opacity-40",
      )}
    >
      {label}
    </button>
  );
}

function Group({
  label,
  children,
  disabled,
}: {
  label: string;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-col gap-1">
      <span
        className={cn(
          "text-[11px] font-medium uppercase tracking-wider",
          disabled ? "text-muted-foreground/40" : "text-muted-foreground",
        )}
      >
        {label}
      </span>
      <div className="flex flex-wrap gap-0.5">{children}</div>
    </div>
  );
}

export function SidebarFilterMenu({
  filter,
  onChange,
  onMarkAllRead,
  markAllReadBusy,
  unreadCount,
  onOpenChange,
}: {
  filter: SidebarFilter;
  onChange: (next: SidebarFilter) => void;
  onMarkAllRead: () => void;
  markAllReadBusy?: boolean;
  /**
   * How many unread chats "Mark all read" would clear under the current
   * selection, or null while that is not known. The number sits on the
   * button so the person sees what the click covers before they click, and
   * a zero disables it: there is nothing to confirm.
   */
  unreadCount?: number | null;
  /** The menu opening is when the count above is worth fetching. */
  onOpenChange?: (open: boolean) => void;
}) {
  const statusDisabled = isStatusAxisDisabled(filter);
  const offDefault = !isDefaultSidebarFilter(filter);
  const summary = sidebarFilterSummary(filter);
  const nothingUnread = unreadCount === 0;
  const isMobile = useIsMobile();
  // Controlled so a choice can close the menu: picking a pill is the whole
  // errand, and a panel that stays open after it reads as not having taken
  // the click (operator ruling 2026-09-15). Reset and Mark all read close it
  // for the same reason; Mark all read hands over to its own confirmation.
  const [open, setOpen] = useState(false);
  const setOpenAndTell = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };
  const choose = (next: SidebarFilter) => {
    onChange(next);
    setOpenAndTell(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpenAndTell}>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-sidebar-touch-target
                aria-label={`Filter chats (${summary})`}
                className="relative flex items-center text-muted-foreground/50 transition-colors hover:text-foreground"
              >
                <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                {offDefault ? (
                  <span
                    data-testid="sidebar-filter-badge"
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-primary"
                  />
                ) : null}
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          {/* The tooltip says the selection in words, so the dot badge does not
              have to carry the whole story. */}
          <TooltipContent side="bottom">{summary}</TooltipContent>
        </Tooltip>
      </TooltipProvider>

      {/* Desktop: beside the sidebar with a nub, the way the agent and project
          pickers open, so it reads as the sidebar's own panel rather than a
          dropdown over the list. Mobile keeps the drop-down: there is no room
          to the right of a full-width sidebar. */}
      <PopoverContent
        side={isMobile ? "bottom" : "right"}
        align={isMobile ? "end" : "start"}
        arrow={!isMobile}
        collisionPadding={8}
        className="w-64 p-3"
      >
        <div className="flex flex-col gap-3">
          <Group label="Chats">
            {CHATS_FILTER_ORDER.map((option: ChatsFilter) => (
              <Pill
                key={option}
                active={filter.chats === option}
                label={CHATS_FILTER_LABELS[option]}
                onSelect={() => choose({ ...filter, chats: option })}
              />
            ))}
          </Group>

          <Group label="Status" disabled={statusDisabled}>
            {STATUS_ORDER.map((option) => (
              <Pill
                key={option}
                active={!statusDisabled && filter.status === option}
                disabled={statusDisabled}
                label={STATUS_FILTER_LABELS[option]}
                onSelect={() => choose({ ...filter, status: option })}
              />
            ))}
          </Group>

          <div className="flex items-center justify-between border-t border-sidebar-border pt-2">
            <button
              type="button"
              onClick={() => {
                setOpenAndTell(false);
                onMarkAllRead();
              }}
              disabled={markAllReadBusy || nothingUnread}
              title={nothingUnread ? `Nothing unread under ${summary}` : `Mark every unread chat under ${summary} read`}
              className="text-[12px] text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60"
            >
              {typeof unreadCount === "number" ? `Mark all read (${unreadCount})` : "Mark all read"}
            </button>
            {offDefault ? (
              <button
                type="button"
                onClick={() => choose(DEFAULT_SIDEBAR_FILTER)}
                className="text-[12px] text-muted-foreground transition-colors hover:text-foreground"
              >
                Reset
              </button>
            ) : null}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
