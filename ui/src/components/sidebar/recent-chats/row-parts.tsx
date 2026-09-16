/** The small controls a chat row is built from. */
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
export function UnreadCountBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <>
      <span className="sr-only">{count} unread agent {count === 1 ? "message" : "messages"}</span>
      <span
        aria-hidden="true"
        data-sidebar-chat-unread-badge
        className="min-w-4 shrink-0 rounded-full bg-primary px-1 py-0.5 text-center text-[10px] font-medium leading-none tabular-nums text-primary-foreground"
      >
        {count > 99 ? "99+" : count}
      </span>
    </>
  );
}

/**
 * The mark on a lead row whose helper list is folded away: a chevron and the
 * number of chats behind it, so a folded lead never reads as a lead with no
 * helpers. The count carries the "More helpers" tail as well, because that is
 * what the fold hid.
 */
export function HiddenHelpersBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <>
      <span className="sr-only">{count} helper {count === 1 ? "chat" : "chats"} hidden</span>
      <span
        aria-hidden="true"
        data-sidebar-chat-helpers-hidden
        className="flex shrink-0 items-center gap-0.5 text-[10px] font-medium leading-none tabular-nums opacity-70"
      >
        <ChevronDown className="h-3 w-3" strokeWidth={2} />
        {count > 99 ? "99+" : count}
      </span>
    </>
  );
}

export function SidebarSelectionCheckbox({
  selected,
  disabled,
}: {
  selected: boolean;
  disabled: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors ${
        disabled
          ? "border-muted-foreground/25 bg-muted/30"
          : selected
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground/60 bg-background"
      }`}
    >
      {selected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
    </span>
  );
}

export function SidebarChatSelectButton({
  title,
  selectionMode,
  selected,
  disabled,
  active,
  icon,
  onBeginSelection,
  onSelectionClick,
  onSelectionPointerDown,
  onSelectionPointerEnter,
}: {
  title: string;
  selectionMode: boolean;
  selected: boolean;
  disabled: boolean;
  active: boolean;
  icon: ReactNode;
  onBeginSelection: () => void;
  onSelectionClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onSelectionPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onSelectionPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-sidebar-touch-target
      disabled={disabled}
      aria-label={`${selected ? "Deselect" : "Select"} ${title}`}
      aria-pressed={selectionMode ? selected : undefined}
      title={`Select ${title}`}
      onClick={(event) => {
        event.stopPropagation();
        if (selectionMode) onSelectionClick(event);
        else onBeginSelection();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        if (selectionMode) onSelectionPointerDown(event);
      }}
      onPointerEnter={(event) => {
        if (selectionMode) onSelectionPointerEnter(event);
      }}
      className={`shrink-0 py-1.5 pl-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        disabled
          ? "cursor-not-allowed text-muted-foreground"
          : active
            ? "text-sidebar-primary-foreground"
            : "text-brand-icon"
      }`}
    >
      {selectionMode
        ? <SidebarSelectionCheckbox selected={selected} disabled={disabled} />
        : icon}
    </button>
  );
}
