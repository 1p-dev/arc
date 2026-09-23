import { Loader2, MessageSquare, MoreHorizontal, Pin, Users } from "lucide-react";
import type { DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, MutableRefObject, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { sessionTitle } from "@/components/session-helpers";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { HiddenHelpersBadge, SidebarChatSelectButton, UnreadCountBadge } from "./row-parts";
import type { LeadHelperToggle } from "./lead-helper-collapse";
import { type SessionMenuAction, displayTitle, sessionRowActions } from "./session-rows";
/**
 * One chat in the sidebar list.
 *
 * The row is drawn in three places -- pinned, inside a folder, and in the day
 * groups -- so its inputs arrive as one context object rather than twenty props
 * repeated at each call site. The list builds that object once per render.
 */
export interface ChatRowContext {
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
  clickSelection: (event: ReactMouseEvent<HTMLElement>, sessionKey: string) => void;
  beginSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string, selected: boolean) => void;
  continueSelectionDrag: (event: ReactPointerEvent<HTMLElement>, sessionKey: string) => void;
  projectOrganisation: boolean;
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
    clickSelection, beginSelectionDrag, continueSelectionDrag,
    projectOrganisation,
  } = ctx;
    const raw = sessionTitle(s);
    const title = displayTitle(raw);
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
    // The fold belongs to this row only when this row is the lead it hangs
    // off; every other row draws and behaves as it always did.
    const foldHelpers = !selectionMode && helperToggle && helperToggle.key === s.key.toLowerCase()
      ? helperToggle
      : null;
    if (rename.editingKey === s.key) {
      return (
        <div key={s.key} className="px-3 py-1.5" style={padLeft ? { paddingLeft: padLeft } : undefined}>
          <input
            ref={rename.inputRef}
            value={rename.value}
            onChange={(e) => rename.setValue(e.target.value)}
            onKeyDown={rename.onKeyDown}
            onBlur={rename.onBlur}
            autoFocus
            className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
          />
        </div>
      );
    }
    const actions = protectedSession
      ? []
      : sessionRowActions(
          isPinned,
          (a) => onMenuAction(a, s.key, isPinned, title),
          [
            ...(projectOrganisation ? [folderActionFor(s)] : []),
            projectActionFor(s, isRunning),
          ],
          { includePin: projectOrganisation },
        );
    const contextActions = selectionMode
      ? (isSelected ? selectionActions : [])
      : actions;
    return (
      <RowActionsContextMenu
        key={s.key}
        items={busyKeys.has(s.key) ? [] : contextActions}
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
        className={`group relative flex items-stretch rounded-l-full ${
          selectionMode
            ? selectionDisabled
              ? "opacity-45"
              : isSelected
                ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                : "hover:bg-sidebar-accent"
            : isActive
              ? "bg-sidebar-primary"
              : isParent
                ? "bg-sidebar-accent"
                : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent data-[state=open]:bg-sidebar-accent"
        } ${draggedChatKeys.includes(s.key) ? "select-none opacity-70" : ""}`}
        style={padLeft ? { paddingLeft: padLeft } : undefined}
      >
        <SidebarChatSelectButton
          title={title}
          selectionMode={selectionMode}
          selected={isSelected}
          disabled={selectionDisabled}
          active={isActive}
          icon={(
            <MessageSquare
              data-sidebar-chat-leading-icon
              className={`h-4 w-4 ${
                isActive || isUnread ? "fill-current" : "fill-transparent"
              }`}
              strokeWidth={2}
              aria-hidden="true"
            />
          )}
          onBeginSelection={() => { void beginSelectionMode(s.key); }}
          onSelectionClick={(event) => clickSelection(event, s.key)}
          onSelectionPointerDown={(event) => beginSelectionDrag(event, s.key, isSelected)}
          onSelectionPointerEnter={(event) => continueSelectionDrag(event, s.key)}
        />
        <button
          type="button"
          disabled={selectionMode && selectionDisabled}
          onClick={(event) => selectionMode
            ? clickSelection(event, s.key)
            : openSession(s.key, event.currentTarget)}
          onPointerDown={(event) => {
            if (selectionMode) beginSelectionDrag(event, s.key, isSelected);
            else preserveSidebarComposerFocusFrame(event.currentTarget.ownerDocument);
          }}
          onPointerEnter={(event) => {
            if (selectionMode) continueSelectionDrag(event, s.key);
          }}
          onKeyDown={foldHelpers ? (event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            // The button would activate itself a moment later and fold the
            // list straight back; preventing the default keeps one press to
            // one fold, and the click path stays the only one that folds.
            event.preventDefault();
            openSession(s.key, event.currentTarget);
          } : undefined}
          className={`min-w-0 flex-1 py-1.5 pl-2.5 pr-2.5 text-left text-sm font-normal flex items-center ${
            selectionMode
              ? `select-none ${selectionDisabled ? "cursor-not-allowed text-muted-foreground" : "cursor-default text-sidebar-foreground"}`
              : isActive
                ? "text-sidebar-primary-foreground"
                : "text-sidebar-foreground"
          }`}
          title={selectionMode && isRunning ? `${title} — running` : title}
          aria-current={!selectionMode && isActive ? "page" : undefined}
          aria-expanded={foldHelpers ? foldHelpers.expanded : undefined}
          aria-pressed={selectionMode ? isSelected : undefined}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              {isPinned && projectOrganisation && <Pin className={`w-3 h-3 shrink-0 ${isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}`} />}
              <span className="min-w-0 flex-1 truncate">{title}</span>
              {s.room === "team" && <Users data-sidebar-chat-team-room role="img" aria-label="Team room" className={`w-3 h-3 shrink-0 ${isActive ? "text-sidebar-primary-foreground/70" : "text-muted-foreground"}`} />}
              {hasLiveCall && <LiveCallBadge className={isActive ? "text-sidebar-primary-foreground" : undefined} />}
              {foldHelpers && !foldHelpers.expanded ? <HiddenHelpersBadge count={foldHelpers.hiddenCount} /> : null}
              <UnreadCountBadge count={isUnread ? unreadCount : 0} />
            </div>
          </div>
        </button>
        {busyKeys.has(s.key) ? (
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
            trigger={
              <button
                data-sidebar-chat-action
                data-sidebar-touch-target
                type="button"
                aria-label={`${title} chat actions`}
                onClick={(e) => e.stopPropagation()}
                className={`absolute right-0 top-0 bottom-0 flex items-center pl-5 pr-1.5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 transition-opacity focus:outline-none bg-gradient-to-r from-transparent to-40% ${isActive ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground data-[state=open]:text-sidebar-primary-foreground [&>span]:hover:bg-white/20 [&[data-state=open]>span]:bg-white/20" : "to-sidebar-accent text-muted-foreground hover:text-foreground data-[state=open]:text-foreground [&>span]:hover:bg-white [&[data-state=open]>span]:bg-white"}`}
              >
                <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" /></span>
              </button>
            }
          />
        ) : null}
      </div>
      </RowActionsContextMenu>
  );
}
