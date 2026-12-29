import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Bot, Check, ChevronRight, SlidersHorizontal } from "lucide-react";
import { DRAWER_ROW } from "@/components/sidebar/drawer-rows";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { useIsMobile } from "@/hooks/use-mobile";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  CHATS_FILTER_LABELS,
  CHATS_FILTER_ORDER,
  DEFAULT_SIDEBAR_FILTER,
  isDefaultSidebarFilter,
  isStatusAxisDisabled,
  quickFilterOf,
  sidebarFilterSummary,
  STATUS_FILTER_LABELS,
  type ChatsFilter,
  type SidebarFilter,
  type StatusFilter,
} from "@/lib/sidebarFilter";
import { cn } from "@/lib/utils";

/**
 * Every filter the chat list has, behind one sliders button.
 *
 * The header used to carry two plain-text controls side by side. Three inline
 * labels read as a run of words rather than a control, so the operator moved
 * the lot into a menu. The button stands in the search box, at its right end,
 * and the filters most people need are chips under it
 * (`SidebarQuickFilters`), so its dot only tells of a filter no chip shows. In
 * the Sidekick panel it stays in the list's first heading as the small glyph
 * it was (`placement="heading"`), with a dot whenever it is off its default.
 *
 * The menu wears the demo's menu style, the same as the corner's options menu
 * (private-repo/1p/plans/ui-shell/ B51, shell-mock.html `.menu`, `.menu-head`, `.menu-item`,
 * `.tick`): a 13px semibold head with Reset at its right, 11px sentence-case
 * group labels, 32px rows each led by the 16px tick box, and Mark all read as
 * a plain row under a hairline. The groups stay radio groups for a screen
 * reader; only the drawing changed from chips to rows.
 *
 * Choosing All in Chats greys the Status group rather than hiding it. All means
 * no filtering at all, and an option that vanishes reads as a bug while one
 * that greys reads as a consequence.
 */

/** The group's name, as the account menu draws it (11px sentence case, muted, 0.02em). */
const GROUP_LABEL = "px-2 pb-0.5 pt-1.5 text-[11px] font-normal leading-4 tracking-[0.02em] text-muted-foreground";

const STATUS_ORDER: readonly StatusFilter[] = ["any", "unread", "read"];

/**
 * A menu row: the account menu's `.acct .menu-item` (32px, 13px, 9px corners,
 * a 10px gap, 8px in), the Hover tone under the pointer and on keyboard focus,
 * as the corner's rows are. The mock's buttons keep the browser's normal
 * tracking. A disabled row greys its text, never its opacity (ruling 4).
 */
const MENU_ROW =
  "flex w-full items-center gap-2.5 rounded-[9px] px-2 text-left text-sm tracking-normal text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent disabled:cursor-default disabled:text-muted-foreground disabled:hover:bg-transparent";
const filterRowClass = (phone: boolean) => cn(MENU_ROW, phone ? DRAWER_ROW : "h-8");

/**
 * One choice: the tick box at the left, filled in the primary tone with the
 * white tick when chosen (the mock's `.tick`), behaving as a radio. Only the
 * chosen row is in the tab order; the group's arrow keys reach the rest.
 */
function Option({
  checked,
  disabled,
  focusable,
  label,
  phone,
  onSelect,
}: {
  checked: boolean;
  disabled?: boolean;
  focusable: boolean;
  label: string;
  phone: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      tabIndex={focusable ? 0 : -1}
      onClick={onSelect}
      data-sidebar-filter-option
      className={filterRowClass(phone)}
    >
      <span
        aria-hidden="true"
        data-sidebar-filter-tick
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border-[1.5px] text-primary-foreground",
          checked ? "border-primary bg-primary" : "border-input",
        )}
      >
        <Check className={cn("h-[11px] w-[11px]", checked ? "visible" : "invisible")} strokeWidth={2.5} />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

/**
 * Arrow keys move between a group's enabled choices, Home and End jump to its
 * ends, Enter or Space picks the focused one (the button's own click): one tab
 * stop per group (dev-skills/accessibility, "Groups of selectable items").
 * Moving does not pick, because picking closes the menu.
 */
function moveWithinGroup(event: ReactKeyboardEvent<HTMLDivElement>) {
  const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
  if (step === undefined && event.key !== "Home" && event.key !== "End") return;
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'),
  );
  if (items.length === 0) return;
  event.preventDefault();
  const at = items.indexOf(event.currentTarget.ownerDocument.activeElement as HTMLButtonElement);
  let next: number;
  if (event.key === "Home") next = 0;
  else if (event.key === "End") next = items.length - 1;
  else if (at < 0) next = step! > 0 ? 0 : items.length - 1;
  else next = (at + step! + items.length) % items.length;
  items[next].focus();
}

/**
 * A group: its label is the mock's `.recents-head` as the account menu draws
 * it (11px sentence case, muted, 0.02em), and it names the radio group.
 */
function Group<T extends string>({
  label,
  options,
  labels,
  value,
  disabled,
  phone,
  onSelect,
}: {
  label: string;
  options: readonly T[];
  labels: Record<T, string>;
  /** The chosen option, or null when none shows as chosen. */
  value: T | null;
  disabled?: boolean;
  phone: boolean;
  onSelect: (option: T) => void;
}) {
  const labelId = useId();
  const tabStop = value !== null && options.includes(value) ? value : options[0];
  return (
    <div
      role="radiogroup"
      aria-labelledby={labelId}
      aria-disabled={disabled || undefined}
      onKeyDown={moveWithinGroup}
    >
      <div
        id={labelId}
        className={GROUP_LABEL}
      >
        {label}
      </div>
      {options.map((option) => (
        <Option
          key={option}
          checked={value === option}
          disabled={disabled}
          focusable={option === tabStop}
          label={labels[option]}
          phone={phone}
          onSelect={() => onSelect(option)}
        />
      ))}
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
  placement = "search-box",
  agent,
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
  /** Where the button sits: in the search box, or a heading's glyph. */
  placement?: "search-box" | "heading";
  /** The picked agent, or "All agents"; its row opens the list of agents. None where something else picks the agent. */
  agent?: { label: string; disabled?: boolean; onOpenList: () => void };
}) {
  const inBox = placement === "search-box";
  const statusDisabled = isStatusAxisDisabled(filter);
  const offDefault = !isDefaultSidebarFilter(filter);
  const dotted = inBox ? quickFilterOf(filter) === null : offDefault;
  const summary = sidebarFilterSummary(filter);
  const nothingUnread = unreadCount === 0;
  const isMobile = useIsMobile();
  // Controlled so a choice can close the menu: picking an option is the whole
  // errand, and a panel that stays open after it reads as not having taken
  // the click (operator ruling 2026-09-15). Reset and Mark all read close it
  // for the same reason; Mark all read hands over to its own confirmation.
  const [open, setOpen] = useState(false);
  /** The list of agents takes the focus as the menu closes for it. */
  const opensAgentList = useRef(false);
  const agentLabelId = useId();
  const setOpenAndTell = (next: boolean) => {
    if (next) opensAgentList.current = false;
    setOpen(next);
    onOpenChange?.(next);
  };
  const choose = (next: SidebarFilter) => {
    onChange(next);
    setOpenAndTell(false);
  };

  const triggerButton = (
    <button
      type="button"
      data-sidebar-filter-trigger
      // In the box its own size is its reach: a wider one would take the ×'s presses.
      {...(inBox ? {} : { "data-sidebar-touch-target": "" })}
      aria-label={`Filter chats (${summary})`}
      className={cn(
        "relative flex shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
        // Selected while its menu is open. Keyed on aria-expanded, not data-state: the Tooltip wrapping this trigger
        // passes its own data-state ("closed", "delayed-open") down and overrides the Popover's "open".
        inBox && "h-7 w-7 rounded-[8px] aria-expanded:bg-sidebar-primary aria-expanded:text-foreground max-md:h-[38px] max-md:w-8",
        !inBox && "aria-expanded:text-foreground",
      )}
    >
      <SlidersHorizontal className={inBox ? "h-4 w-4" : "h-3.5 w-3.5"} strokeWidth={1.75} aria-hidden="true" />
      {dotted ? (
        <span
          data-testid="sidebar-filter-badge"
          aria-hidden="true"
          className={cn(
            "absolute h-1.5 w-1.5 rounded-full bg-primary [corner-shape:round]",
            inBox ? "right-[3px] top-[3px] max-md:right-[5px] max-md:top-2" : "-right-0.5 -top-0.5",
          )}
        />
      ) : null}
    </button>
  );

  // Desktop: beside the sidebar with a nub, the way the agent and project pickers open, so it reads as the sidebar's
  // own panel rather than a dropdown over the list. A phone: the one sheet, since nothing but a sheet opens over a page
  // there (private-repo/1p/plans/mobile-shell/, section 04).
  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpenAndTell}
      trigger={triggerButton}
      wrapTrigger={isMobile ? undefined : (trigger) => (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>{trigger}</TooltipTrigger>
            {/* The tooltip says the selection in words, so the dot badge does not
                have to carry the whole story. */}
            <TooltipContent side="bottom">{summary}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      title="Show in this list"
      titleHidden
      onCloseAutoFocus={(event) => { if (opensAgentList.current) event.preventDefault(); }}
      popover={{ side: "right", align: "start", arrow: true, collisionPadding: 8, className: "w-[248px] p-1.5", "data-sidebar-filter-menu": "" }}
      sheetClassName="[&_[data-sidebar-filter-body]]:px-1.5"
    >
      <div data-sidebar-filter-body data-sidebar-filter-menu={isMobile ? "" : undefined}>
          {/* The mock's .menu-head: the menu's name at 13px semibold, Reset as
              bare muted text at its right while the selection is off default. */}
          <div className="flex items-baseline justify-between px-2.5 pb-1.5 pt-2">
            <span className="text-sm font-semibold leading-[1.45] text-foreground">Show in this list</span>
            {offDefault ? (
              <button
                type="button"
                onClick={() => choose(DEFAULT_SIDEBAR_FILTER)}
                className="rounded-[4px] text-xs tracking-normal text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground"
              >
                Reset
              </button>
            ) : null}
          </div>

          {agent ? (
            <div role="group" aria-labelledby={agentLabelId}>
              <div id={agentLabelId} className={GROUP_LABEL}>Agent</div>
              <button
                type="button"
                data-sidebar-filter-agent
                disabled={agent.disabled}
                onClick={() => {
                  opensAgentList.current = true;
                  setOpenAndTell(false);
                  agent.onOpenList();
                }}
                className={filterRowClass(isMobile)}
              >
                <Bot className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{agent.label}</span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          <Group<ChatsFilter>
            label="Chats"
            options={CHATS_FILTER_ORDER}
            labels={CHATS_FILTER_LABELS}
            value={filter.chats}
            phone={isMobile}
            onSelect={(option) => choose({ ...filter, chats: option })}
          />

          <Group<StatusFilter>
            label="Status"
            options={STATUS_ORDER}
            labels={STATUS_FILTER_LABELS}
            value={statusDisabled ? null : filter.status}
            disabled={statusDisabled}
            phone={isMobile}
            onSelect={(option) => choose({ ...filter, status: option })}
          />

          {/* A plain row under a hairline (the Hairline tone, the mock's --hair),
              its count muted at the right where the corner's rows put a preview.
              The label carries the number so a screen reader hears what the
              click covers, and still starts with the visible words. */}
          <div aria-hidden="true" className="mx-1.5 my-1 h-px bg-input" />
          <button
            type="button"
            onClick={() => {
              setOpenAndTell(false);
              onMarkAllRead();
            }}
            disabled={markAllReadBusy || nothingUnread}
            aria-label={typeof unreadCount === "number" ? `Mark all read (${unreadCount})` : undefined}
            title={nothingUnread ? `Nothing unread under ${summary}` : `Mark every unread chat under ${summary} read`}
            data-sidebar-filter-mark-all-read
            className={filterRowClass(isMobile)}
          >
            <span className="min-w-0 flex-1 truncate">Mark all read</span>
            {typeof unreadCount === "number" ? (
              <span aria-hidden="true" className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                {unreadCount}
              </span>
            ) : null}
          </button>
      </div>
    </ResponsivePopover>
  );
}
