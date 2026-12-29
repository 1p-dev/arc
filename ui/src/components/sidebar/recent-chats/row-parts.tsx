/** The small controls a chat row is built from. */
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Check, ChevronDown, Pin, Users } from "lucide-react";
import { INBOX_ICON } from "@/components/nav/nav-tree";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";

/**
 * A chat's unread count as the small pill: the soft count tone, opaque, 10px
 * tabular figures, round ends (`corner-shape: round`, as badges are). Drawn
 * only; the words a screen reader hears are `UnreadCountText`, which a chat's
 * row puts right after its title.
 */
export function UnreadCountPill({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return (
    <span
      aria-hidden="true"
      data-sidebar-chat-unread-badge
      className={cn(
        "min-w-4 shrink-0 rounded-full px-1 py-0.5 text-center text-[10px] font-medium leading-none tabular-nums [corner-shape:round]",
        COUNT_CIRCLE_FILL,
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * The mark of a chat that waits for the person, in the unread count's place: the Inbox's own symbol in the darker
 * warning tone, without the filled circle so the tray stays readable at row size.
 */
export function NeedsYouMark() {
  return (
    <span
      aria-hidden="true"
      data-sidebar-chat-needs-you
      className="flex h-4 w-4 shrink-0 items-center justify-center text-[hsl(var(--tone-warning-fg))]"
    >
      <INBOX_ICON className="h-4 w-4 shrink-0" strokeWidth={2} />
    </span>
  );
}

/** How many agents work in a chat, from two up; one is every chat. */
export function AgentCount({ count }: { count: number | null | undefined }) {
  if (!count || count < 2) return null;
  return (
    <span data-sidebar-chat-agent-count className="flex shrink-0 items-center gap-0.5 text-xs tabular-nums text-muted-foreground">
      <Users aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
      {count}
      <span className="sr-only"> agents</span>
    </span>
  );
}

/** The unread count in words, for a screen reader only. */
export function UnreadCountText({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return <span className="sr-only">{count} unread agent {count === 1 ? "message" : "messages"}</span>;
}

/**
 * The count and its words together, where the pill follows its label (a
 * folder heading). A chat's row splits them (`ChatRowBody`): the words after the
 * title and the pill at the right of line two.
 */
export function UnreadCountBadge({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return (
    <>
      <UnreadCountText count={count} />
      <UnreadCountPill count={count} />
    </>
  );
}

/** Something unread is out of sight here; `label` says it, since a dot says nothing to a screen reader. */
export function UnreadDot({ label }: { label: string }) {
  return (
    <span data-sidebar-unread-dot className="flex shrink-0 items-center">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary [corner-shape:round]" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * The muted pin at the right end of a pinned chat's row (private-repo/1p/plans/ui-shell/
 * B38, the mock's `.recents .row .pin`): a mark, not a control, so the row's
 * own button and menu stay the only targets.
 */
export function ChatRowPin({ oneLine }: { oneLine?: boolean }) {
  return (
    <Pin
      data-sidebar-chat-pin
      className={`${oneLine ? "ml-1 " : ""}h-3.5 w-3.5 shrink-0 text-muted-foreground`}
      strokeWidth={1.75}
      aria-hidden="true"
    />
  );
}

/**
 * The mark on a lead row whose helper list is folded away: a chevron and the
 * number of chats behind it, so a folded lead never reads as a lead with no
 * helpers. The count carries the "More helpers" tail as well, because that is
 * what the fold hid.
 */
export function HiddenHelpersBadge({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return (
    <>
      <span className="sr-only">{count} helper {count === 1 ? "chat" : "chats"} hidden</span>
      <span
        aria-hidden="true"
        data-sidebar-chat-helpers-hidden
        className="flex shrink-0 items-center gap-0.5 text-[10px] font-medium leading-none tabular-nums text-muted-foreground"
      >
        <ChevronDown className="h-3 w-3" strokeWidth={2} />
        {count > 99 ? "99+" : count}
      </span>
    </>
  );
}

/**
 * The harness a coding-harness chat runs in ("Claude Code", "Codex"), on its
 * list row. A harness chat the operator can type into is listed like any other
 * chat, so the badge is what tells it apart from a chat with an agent.
 */
export function HarnessBadge({ name, active }: { name: string; active?: boolean }) {
  return (
    <span
      data-sidebar-chat-harness
      className={`shrink-0 rounded px-1 py-px text-[10px] font-medium leading-none ${
        active ? "bg-sidebar-primary-foreground/15 text-sidebar-primary-foreground/80" : "bg-muted text-muted-foreground"
      }`}
    >
      {name}
    </span>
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
          ? "border-sidebar-border bg-sidebar"
          : selected
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground bg-background"
      }`}
    >
      {selected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
    </span>
  );
}

/**
 * The checkbox at the left of a chat row in selection mode. Outside selection
 * mode a row has no leading control at all (B38); selection starts from the
 * row's menu, Ctrl or Cmd click, or a long press (B40, useChatSelectionGestures).
 *
 * A row that cannot be selected keeps the box, greyed, and says so with
 * `aria-disabled` rather than `disabled`: it stays part of the row, so a
 * right-click on it still reaches the row's menu (B41).
 */
export function SidebarChatSelectButton({
  title,
  selected,
  disabled,
  onSelectionClick,
  onSelectionPointerDown,
  onSelectionPointerEnter,
}: {
  title: string;
  selected: boolean;
  disabled: boolean;
  onSelectionClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onSelectionPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onSelectionPointerEnter: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      data-sidebar-touch-target
      data-sidebar-chat-select
      aria-disabled={disabled || undefined}
      // One name in both states, with aria-pressed saying which: a name that
      // flipped to "Deselect" on top of aria-pressed said the state twice.
      aria-label={`Select ${title}`}
      aria-pressed={selected}
      title={`Select ${title}`}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onSelectionClick(event);
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        if (!disabled) onSelectionPointerDown(event);
      }}
      onPointerEnter={(event) => {
        if (!disabled) onSelectionPointerEnter(event);
      }}
      className={`flex shrink-0 items-center self-stretch pl-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
        disabled ? "cursor-not-allowed" : "cursor-default"
      }`}
    >
      <SidebarSelectionCheckbox selected={selected} disabled={disabled} />
    </button>
  );
}
