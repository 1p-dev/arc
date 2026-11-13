/** The small controls a chat row is built from. */
import { type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Check, ChevronDown, Pin } from "lucide-react";

/**
 * A chat's unread count as the small pill: the primary tone, opaque, 10px
 * tabular figures, round ends (`corner-shape: round`, as badges are). Drawn
 * only; the words a screen reader hears are `UnreadCountText`, so a row can
 * put the pill before its title while the title is still read first.
 */
export function UnreadCountPill({ count }: { count: number }) {
  if (!(count > 0)) return null;
  return (
    <span
      aria-hidden="true"
      data-sidebar-chat-unread-badge
      className="min-w-4 shrink-0 rounded-full bg-primary px-1 py-0.5 text-center text-[10px] font-medium leading-none tabular-nums text-primary-foreground [corner-shape:round]"
    >
      {count > 99 ? "99+" : count}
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
 * folder heading). A chat row splits them (private-repo/1p/plans/ui-shell/ B47): the pill
 * at the left of the title, where it was before the restyle, and the words
 * after the title, so the row is read title first.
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

/**
 * The muted pin at the right end of a pinned chat's row (private-repo/1p/plans/ui-shell/
 * B38, the mock's `.recents .row .pin`): a mark, not a control, so the row's
 * own button and menu stay the only targets.
 */
export function ChatRowPin() {
  return (
    <Pin
      data-sidebar-chat-pin
      className="ml-1 h-3.5 w-3.5 shrink-0 text-muted-foreground"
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
