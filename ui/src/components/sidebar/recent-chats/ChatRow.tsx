import { CheckSquare, Loader2, MoreHorizontal, MoreVertical, Users, X } from "lucide-react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent, ReactElement, ReactNode, RefObject } from "react";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { sessionTitle } from "@/components/session-helpers";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { COARSE_ROW_DOTS_HEIGHT } from "@/components/sidebar/drawer-rows";
import { ChatRowBody } from "./ChatRowBody";
import { chatRowContent } from "./chat-picture";
import { HarnessBadge, HiddenHelpersBadge, SidebarChatSelectButton } from "./row-parts";
import type { LeadHelperToggle } from "./lead-helper-collapse";
import { SIDEBAR_ROW_DOTS_FOCUS } from "./list-classes";
import { type SessionMenuAction, displayTitle, sessionRowActions } from "./session-rows";
import { startsSelectionByClick } from "./useChatSelectionGestures";

/**
 * One chat in the sidebar list.
 *
 * The row is drawn in three places -- pinned, inside a folder, and in the day
 * groups -- so its inputs arrive as one context object rather than twenty props
 * repeated at each call site. The list builds that object once per render.
 *
 * It is a 56px row with 9px corners: the chat's picture and two lines
 * (`ChatRowBody`). An unread chat is told by its title's weight and by its count
 * at the right of line two. In Sidekick's panel it is one line of 32px (`oneLine`).
 */
export interface ChatRowContext {
  /** One line a chat, as Sidekick's panel lists them: there every row would name the same agent. */
  oneLine?: boolean;
  /** False on a runtime that does not advertise `chat.avatar.initials`: "Change picture" is omitted. */
  canChangePicture?: boolean;
  /** Lower-cased key of the chat currently open, or null. */
  activeKey: string | null;
  /** Lower-cased key of the open chat's root lead when that root's row is in
   *  the list and the open chat is one of its helpers: the row is marked as
   *  the parent of the selection, and the selection shows under it. */
  parentKey?: string | null;
  /** Lower-cased keys of chats mid-turn; these cannot be selected. */
  activeKeyLookup: Set<string>;
  /** Lower-cased keys of chats with a live telephone call (lib/telephony-call-store). */
  liveCallKeys: ReadonlySet<string>;
  /** Lower-cased keys of the chats that wait for the person (`useChatsNeedingYou`). */
  needsYouKeys?: ReadonlySet<string>;
  /** An agent's own name; undefined for one that no longer exists. */
  agentNameOf?: (agentId: string | undefined) => string | undefined;
  effectivePinnedKeys: Set<string>;
  selectedKeys: Set<string>;
  /** Keys with a request in flight, shown as a spinner in place of the menu. */
  busyKeys: Set<string>;
  /** Set when the open chat's own row carries a helper list that folds away;
   *  that row then says whether the list is open and clicking it folds it
   *  rather than opening the chat again (lead-helper-collapse). */
  helperToggle?: LeadHelperToggle | null;
  draggedChatKeys: string[];
  selectionMode: boolean;
  selectionActions: RowAction[];
  rename: {
    editingKey: string | null;
    value: string;
    inputRef: RefObject<HTMLInputElement>;
    setValue: (value: string) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
    onBlur: () => void;
  };
  /** Shared with the list so a menu-dismissing click cannot also open a chat. */
  menuClosedAtRef: MutableRefObject<number>;
  folderActionFor: (session: TaggedSessionRow) => RowAction;
  projectActionFor: (session: TaggedSessionRow, isRunning: boolean) => RowAction;
  canDragChat: (sessionKey: string, isSelected: boolean) => boolean;
  beginChatDrag: (event: ReactDragEvent<HTMLElement>, sessionKey: string, title: string, isSelected: boolean) => void;
  setDraggedChatKeys: (keys: string[]) => void;
  onMenuAction: (action: SessionMenuAction, key: string, isPinned: boolean, title: string) => void;
  openSession: (key: string, target: HTMLElement) => void;
  beginSelectionMode: (sessionKey: string) => Promise<void>;
  /** In selection mode: add one row to the selection (its menu's "Select this chat"). */
  selectChat: (sessionKey: string) => void;
  /** Leave selection mode, the same exit the selection bar's close uses. */
  cancelSelection: () => void;
  clickSelection: (event: ReactMouseEvent<HTMLElement>, sessionKey: string) => void;
  beginSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string, selected: boolean) => void;
  continueSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string) => void;
  beginSelectionLongPress: (event: ReactPointerEvent<HTMLElement>, sessionKey: string, onLongPress: () => void) => void;
  moveSelectionLongPress: (event: ReactPointerEvent<HTMLElement>) => void;
  takeLongPressContextMenu: (event: ReactMouseEvent<HTMLElement>, sessionKey: string) => boolean;
  takeLongPressClick: (sessionKey: string) => boolean;
  projectOrganisation: boolean;
}

/**
 * What a chat row's right-click menu holds. Never empty (B41): a row handed
 * an empty list used to get no menu trigger at all (RowActionsContextMenu
 * renders a bare row for one), so the browser's own menu opened on a busy row,
 * on the Engram chat and, in selection mode, on every row that was not
 * selected. Now:
 *
 * - a busy row has one disabled line;
 * - in selection mode a selected row has the selection's actions, and any
 *   other row has "Select this chat" (B40) and "Cancel selection", the Select
 *   item having become the way out;
 * - a row with no actions of its own (the Engram chat) says so in one
 *   disabled line;
 * - otherwise the row's actions, whose first item is Select.
 */
export function chatRowMenuItems({
  actions,
  busy,
  selectionMode,
  isSelected,
  selectionDisabledReason,
  selectionActions,
  onSelectChat,
  onCancelSelection,
}: {
  actions: RowAction[];
  busy: boolean;
  selectionMode: boolean;
  isSelected: boolean;
  /** Why this row cannot join a selection, or null when it can. */
  selectionDisabledReason: string | null;
  selectionActions: RowAction[];
  onSelectChat: () => void;
  onCancelSelection: () => void;
}): RowAction[] {
  if (busy) return [{ key: "busy", label: "Working…", icon: Loader2, disabled: true }];
  if (selectionMode) {
    if (isSelected && selectionActions.length > 0) return selectionActions;
    return [
      {
        key: "select-chat",
        label: "Select this chat",
        icon: CheckSquare,
        disabled: selectionDisabledReason !== null,
        hint: selectionDisabledReason ?? undefined,
        onSelect: onSelectChat,
      },
      {
        key: "cancel-selection",
        label: "Cancel selection",
        icon: X,
        separatorBefore: true,
        onSelect: onCancelSelection,
      },
    ];
  }
  if (actions.length === 0) return [{ key: "no-actions", label: "No actions for this chat", disabled: true }];
  return actions;
}

/** Why a row cannot be selected: running chats and the Engram chat stay out. */
export function selectionDisabledReason(protectedSession: boolean, isRunning: boolean): string | null {
  if (isRunning) return "Running";
  if (protectedSession) return "Reserved";
  return null;
}

const CHOSEN = "bg-sidebar-primary text-sidebar-primary-foreground [--entry-tile:var(--sidebar-background)]";
const HOVERED = "hover:bg-sidebar-accent hover:[--entry-tile:var(--sidebar-background)]";

/**
 * The row root's classes, shared by the recent, folder and pinned rows. The
 * selected chat wears the demo's Active tone (`--sidebar-primary`, the mock's
 * `.row[aria-current]`), a hover the Hover tone; a selected row in selection
 * mode takes the Active tone too, and a row that cannot be selected greys its
 * text. All of it opaque paint (ruling 4: no translucent fill under text, no
 * dimming by opacity).
 *
 * On a fill an icon's tile takes the list's own tone (`--entry-tile`, EntryPicture): the tile's usual one is the fill's
 * in the dark theme, and nearly so in the light one.
 */
export function chatRowClassName({
  selectionMode,
  selectionDisabled,
  isSelected,
  isActive,
  isParent,
  isDragged,
  oneLine,
}: {
  selectionMode: boolean;
  selectionDisabled: boolean;
  isSelected: boolean;
  isActive: boolean;
  isParent: boolean;
  isDragged: boolean;
  oneLine?: boolean;
}): string {
  const state = selectionMode
    ? selectionDisabled
      ? "text-muted-foreground"
      : isSelected
        ? CHOSEN
        : HOVERED
    : isActive
      ? CHOSEN
      : isParent
        ? "bg-sidebar-accent [--entry-tile:var(--sidebar-background)]"
        : `${HOVERED} has-[[data-state=open]]:bg-sidebar-accent has-[[data-state=open]]:[--entry-tile:var(--sidebar-background)] data-[state=open]:bg-sidebar-accent data-[state=open]:[--entry-tile:var(--sidebar-background)]`;
  return `group relative flex ${oneLine ? "h-8" : "h-14"} items-stretch rounded-[9px] py-px bg-clip-content ${state}${isDragged ? " select-none opacity-70" : ""}`;
}

/**
 * The classes of the row's own button, which `ChatRowBody` fills. The title's
 * weight carries the state: medium on the open chat (the mock's
 * `.row[aria-current]`), semibold on an unread one (B38).
 */
export function chatRowButtonClassName({
  selectionMode,
  selectionDisabled,
  isActive,
  isUnread,
  oneLine,
}: {
  selectionMode: boolean;
  selectionDisabled: boolean;
  isActive: boolean;
  isUnread: boolean;
  oneLine?: boolean;
}): string {
  const tone = selectionMode
    ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
    : isActive
      ? "text-sidebar-primary-foreground"
      : "text-sidebar-foreground";
  // Unread reads as bold (private-repo/1p/plans/ui-shell/ B38): semibold, a clear step above the open chat's medium, which also carries the Active fill.
  const weight = isUnread ? "font-semibold" : !selectionMode && isActive ? "font-medium" : "font-normal";
  // The corner is the row's fill's, so the keyboard ring, drawn inside the
  // row (index.css, [data-sidebar-navigation-row]), follows it.
  return `flex min-w-0 flex-1 items-center ${oneLine ? "gap-1.5" : "gap-2.5"} rounded-[8px] text-left text-sm ${selectionMode ? "pl-2.5" : "pl-[9px]"} pr-[9px] ${weight} ${tone}`;
}

/** The box of a row being renamed, as tall as the row it stands for. */
export function chatRowRenameClassName(oneLine?: boolean): string {
  return oneLine ? "px-[9px] py-0.5" : "flex h-14 items-center px-[9px]";
}

/**
 * The row's menu dots at its right end. On a pointer with hover they sit hidden
 * over a fade strip until hovered or focused; on a coarse (touch) pointer,
 * two-line rows show upright dots (`MoreVertical`) at the end of line two inside
 * a 44x44px target anchored to the row's bottom-right so it stays clear of the
 * neighbouring rows while leaving the rest of the row to open the chat.
 * An element, not a component: Radix's trigger clones it and needs its ref on
 * the button itself. Keyboard focus rings the dots' circle (SIDEBAR_ROW_DOTS_FOCUS);
 * a row's menu gives focus back here.
 */
export function chatRowActionsTrigger(title: string, isActive: boolean, oneLine = false): ReactElement {
  const phone = !oneLine;
  return (
    <button
      data-sidebar-chat-action
      data-sidebar-touch-target
      type="button"
      aria-label={`${title} chat actions`}
      onClick={(e) => e.stopPropagation()}
      className={`absolute right-0 top-px bottom-px flex items-center rounded-r-[8px] pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity ${SIDEBAR_ROW_DOTS_FOCUS} bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-card [&[data-state=open]>span]:bg-card" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-card [&[data-state=open]>span]:bg-card"}${phone ? ` [@media(pointer:coarse)]:top-auto ${COARSE_ROW_DOTS_HEIGHT} [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:items-end [@media(pointer:coarse)]:justify-end [@media(pointer:coarse)]:bg-none [@media(pointer:coarse)]:pb-[7px] [@media(pointer:coarse)]:pl-0 [@media(pointer:coarse)]:pr-[3px] [@media(pointer:coarse)]:opacity-100` : ""}`}
    >
      <span className="rounded-full p-0.5">
        <MoreHorizontal aria-hidden="true" className={`w-3.5 h-3.5${phone ? " [@media(pointer:coarse)]:hidden" : ""}`} />
        {phone ? <MoreVertical aria-hidden="true" className="hidden h-4 w-4 [@media(pointer:coarse)]:block" strokeWidth={1.75} /> : null}
      </span>
    </button>
  );
}

export function renderChatRow(
  s: TaggedSessionRow,
  ctx: ChatRowContext,
  padLeft = 0,
): ReactNode {
  const {
    activeKey, parentKey, activeKeyLookup, liveCallKeys, effectivePinnedKeys, selectedKeys, busyKeys, helperToggle,
    draggedChatKeys, selectionMode, selectionActions, rename, menuClosedAtRef,
    folderActionFor, projectActionFor, canDragChat, beginChatDrag,
    setDraggedChatKeys, onMenuAction, openSession, beginSelectionMode,
    selectChat, cancelSelection, clickSelection, beginSelectionDrag, continueSelectionDrag,
    beginSelectionLongPress, moveSelectionLongPress, takeLongPressContextMenu, takeLongPressClick,
    projectOrganisation,
  } = ctx;
    const raw = sessionTitle(s);
    const title = displayTitle(raw);
    // The chat's own, never its agent's: a chat can run on another harness than its agent usually does.
    const harnessId = s.harness;
    const isPinned = effectivePinnedKeys.has(s.key);
    const isActive = s.key.toLowerCase() === activeKey;
    const isParent = !isActive && !!parentKey && s.key.toLowerCase() === parentKey;
    const isUnread = s.unread && !isActive;
    const unreadCount = s.unreadAgentCount;
    const protectedSession = isEngramSession(s.key, s.agentId);
    const isRunning = activeKeyLookup.has(s.key.toLowerCase());
    const hasLiveCall = liveCallKeys.has(s.key.toLowerCase());
    const isSelected = selectedKeys.has(s.key);
    const selectionDisabled = protectedSession || isRunning;
    const busy = busyKeys.has(s.key);
    // The fold belongs to this row only when this row is the lead it hangs
    // off; every other row draws and behaves as it always did.
    const foldHelpers = !selectionMode && helperToggle && helperToggle.key === s.key.toLowerCase()
      ? helperToggle
      : null;
    if (rename.editingKey === s.key) {
      return (
        <div key={s.key} className={chatRowRenameClassName(ctx.oneLine)} style={padLeft ? { paddingLeft: padLeft } : undefined}>
          <input
            ref={rename.inputRef}
            value={rename.value}
            onChange={(e) => rename.setValue(e.target.value)}
            onKeyDown={rename.onKeyDown}
            onBlur={rename.onBlur}
            autoFocus
            className="w-full text-sm bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
          />
        </div>
      );
    }
    const actions = protectedSession
      ? []
      : sessionRowActions(
          s.key,
          isPinned,
          (a) => onMenuAction(a, s.key, isPinned, title),
          [
            ...(projectOrganisation ? [folderActionFor(s)] : []),
            projectActionFor(s, isRunning),
          ],
          { includePin: projectOrganisation, includePicture: !ctx.oneLine && ctx.canChangePicture !== false },
        );
    const menuItems = chatRowMenuItems({
      actions,
      busy,
      selectionMode,
      isSelected,
      selectionDisabledReason: selectionDisabledReason(protectedSession, isRunning),
      selectionActions,
      onSelectChat: () => selectChat(s.key),
      onCancelSelection: cancelSelection,
    });
    // Ctrl or Cmd click and the long press start selection with this row
    // (B40); the Engram chat is never selectable, so it starts nothing.
    const startSelection = protectedSession ? null : () => { void beginSelectionMode(s.key); };
    return (
      <RowActionsContextMenu
        key={s.key}
        items={menuItems}
        arrow={selectionMode && isSelected}
        contentClassName="w-52"
        onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
      >
      <div
        data-sidebar-navigation-row
        data-sidebar-navigation-current={!selectionMode && isActive ? "true" : undefined}
        data-sidebar-navigation-parent={!selectionMode && isParent ? "true" : undefined}
        data-sidebar-chat-unread={isUnread ? "true" : "false"}
        data-sidebar-chat-live-call={hasLiveCall ? "true" : undefined}
        data-sidebar-chat-row
        draggable={canDragChat(s.key, isSelected)}
        onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
        onDragEnd={() => setDraggedChatKeys([])}
        // The row's one context-menu handler is Radix's, on this element
        // (RowActionsContextMenu); this runs before it and only claims the
        // contextmenu a touch long press raises.
        onContextMenu={(event) => { takeLongPressContextMenu(event, s.key); }}
        onPointerDown={(event) => {
          if (startSelection) beginSelectionLongPress(event, s.key, startSelection);
        }}
        onPointerMove={moveSelectionLongPress}
        className={chatRowClassName({
          selectionMode,
          selectionDisabled,
          isSelected,
          isActive,
          isParent,
          isDragged: draggedChatKeys.includes(s.key),
          oneLine: ctx.oneLine,
        })}
        style={padLeft ? { paddingLeft: padLeft } : undefined}
      >
        {selectionMode ? (
          <SidebarChatSelectButton
            title={title}
            selected={isSelected}
            disabled={selectionDisabled}
            onSelectionClick={(event) => clickSelection(event, s.key)}
            onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
            onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
          />
        ) : null}
        <button
          type="button"
          aria-disabled={selectionMode && selectionDisabled ? true : undefined}
          onClick={(event) => {
            if (takeLongPressClick(s.key)) return;
            if (selectionMode) {
              if (!selectionDisabled) clickSelection(event, s.key);
              return;
            }
            if (startSelection && startsSelectionByClick(event)) {
              event.preventDefault();
              startSelection();
              return;
            }
            openSession(s.key, event.currentTarget);
          }}
          onPointerDown={(event) => {
            if (selectionMode) {
              if (!selectionDisabled) beginSelectionDrag(event, s.key, isSelected);
            } else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
          }}
          onPointerEnter={(event) => {
            if (selectionMode && !selectionDisabled) continueSelectionDrag(event, s.key);
          }}
          onKeyDown={foldHelpers ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            // The button would activate itself a moment later and fold the
            // list straight back; preventing the default keeps one press to
            // one fold, and the click path stays the only one that folds.
            event.preventDefault();
            openSession(s.key, event.currentTarget);
          } : undefined}
          className={chatRowButtonClassName({ selectionMode, selectionDisabled, isActive, isUnread, oneLine: ctx.oneLine })}
          title={selectionMode && isRunning ? `${title} — running` : title}
          aria-current={!selectionMode && isActive ? "page" : undefined}
          aria-expanded={foldHelpers ? foldHelpers.expanded : undefined}
          aria-pressed={selectionMode ? isSelected : undefined}
        >
          <ChatRowBody
            sessionKey={s.key}
            title={title}
            agentName={ctx.agentNameOf?.(s.agentId)}
            {...chatRowContent(s)}
            unreadCount={isUnread ? unreadCount : 0}
            needsYou={ctx.needsYouKeys?.has(s.key.toLowerCase())}
            pinned={isPinned && projectOrganisation}
            oneLine={ctx.oneLine}
            marks={<>
              {harnessId ? <HarnessBadge name={acpHarnessDisplayName(harnessId)} active={isActive} /> : null}
              {s.room === "team" && <Users data-sidebar-chat-team-room role="img" aria-label="Team room" className={`w-3 h-3 shrink-0 ${isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}`} />}
              {hasLiveCall && <LiveCallBadge className={isActive ? "text-sidebar-primary-foreground" : undefined} />}
              {foldHelpers && !foldHelpers.expanded ? <HiddenHelpersBadge count={foldHelpers.hiddenCount} /> : null}
            </>}
          />
        </button>
        {busy ? (
          <span className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground">
            <Loader2 className="w-3 h-3 animate-spin" />
          </span>
        ) : !selectionMode ? (
          <RowActionsDropdown
            items={actions}
            modal={false}
            side="right"
            align="end"
            arrow
            contentClassName="w-52"
            trigger={chatRowActionsTrigger(title, isActive, ctx.oneLine)}
          />
        ) : null}
      </div>
      </RowActionsContextMenu>
  );
}
