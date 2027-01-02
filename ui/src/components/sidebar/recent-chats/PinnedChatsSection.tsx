import { ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { sessionTitle } from "@/components/session-helpers";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import { moveKeysAroundTarget, type useChatFolders } from "@/hooks/useChatFolders";
import { SidebarChatDropZone } from "@/components/sidebar/recent-chats/SidebarChatDropZone";
import type { TaggedSessionRow } from "@/monitors/hooks";
import type { SidebarSelectionBusyAction } from "./SidebarChatSelectionControls";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { ChatRowBody } from "./ChatRowBody";
import { chatRowContent } from "./chat-picture";
import { HiddenHelpersBadge, SidebarChatSelectButton } from "./row-parts";
import { displayTitle, sessionRowActions } from "./session-rows";
import {
  chatRowActionsTrigger,
  chatRowButtonClassName,
  chatRowClassName,
  chatRowMenuItems,
  chatRowRenameClassName,
  selectionDisabledReason,
  type ChatRowContext,
} from "./ChatRow";
import { SIDEBAR_GROUP_HEADER, SIDEBAR_GROUP_HEADING, SIDEBAR_GROUP_TOGGLE } from "./list-classes";
import { startsSelectionByClick } from "./useChatSelectionGestures";
export type PinnedDropTarget = { key: string; position: "before" | "after" } | null;

/**
 * The pinned block at the top of the sidebar's chat list.
 *
 * It draws its own rows rather than reusing ChatRow: a pinned row carries the
 * reorder affordances (drag between rows, move up/down) that an ordinary row
 * has no use for. Everything the two forms DO share arrives as `rowCtx`, the
 * same object ChatRow takes, and the look, the menu and the selection entry
 * points come from ChatRow's helpers and what stands in the row from
 * `ChatRowBody`, so the shared half stays in one place.
 */
export interface PinnedChatsSectionProps {
  rowCtx: ChatRowContext;
  pinnedSessions: TaggedSessionRow[];
  /** Every pinned chat's key, those a filter hides included: what a new order is made from. */
  pinKeysInOrder: readonly string[];
  /** The slice actually drawn: all of them when expanded, the first N when not. */
  visiblePins: TaggedSessionRow[];
  /** Dragged keys that are not themselves pinned, i.e. candidates to pin by drop. */
  draggedUnpinnedChatKeys: string[];
  pinnedDropTarget: PinnedDropTarget;
  setPinnedDropTarget: (target: PinnedDropTarget | ((current: PinnedDropTarget) => PinnedDropTarget)) => void;
  pinnedModeLabel: string;
  nextPinnedMode: ReturnType<typeof useChatFolders>["pinnedMode"];
  folders: ReturnType<typeof useChatFolders>;
  filterAgentName: string;
  pinChats: (sessionKeys: readonly string[]) => Promise<void>;
  /** Move up / move down for one pinned row. */
  pinnedPositionActions: (sessionKey: string) => RowAction[];
  clearSelection: () => void;
  selectionBusyAction: SidebarSelectionBusyAction;
  onNavigate?: () => void;
  /** The team rows to slide open under a pinned row, the same function the
   *  recent list uses, so a pinned chat shows its team exactly as a recent
   *  one does (operator, 2026-09-16). Null when the row has none. Nothing is
   *  drawn above a pinned row: there it would sit under the previous pin and
   *  read as its child (operator, 2026-10-13). */
  teamRowsFor?: (sessionKey: string) => ReactNode;
  /** Lower-cased key of the open chat's root lead, when the open chat is one
   *  of its helpers: that pin is marked as the parent of the selection. */
  parentKey?: string | null;
}

export function PinnedChatsSection({
  rowCtx,
  pinnedSessions,
  pinKeysInOrder,
  visiblePins,
  draggedUnpinnedChatKeys,
  pinnedDropTarget,
  setPinnedDropTarget,
  pinnedModeLabel,
  nextPinnedMode,
  folders,
  filterAgentName,
  pinChats,
  pinnedPositionActions,
  clearSelection,
  selectionBusyAction,
  onNavigate,
  teamRowsFor,
  parentKey,
}: PinnedChatsSectionProps): ReactNode {
  const navigate = useNavigate();
  const {
    activeKey, activeKeyLookup, liveCallKeys, selectedKeys, busyKeys, draggedChatKeys,
    selectionMode, selectionActions, rename, menuClosedAtRef, folderActionFor,
    projectActionFor, canDragChat, beginChatDrag, setDraggedChatKeys,
    onMenuAction, openSession, beginSelectionMode, selectChat, cancelSelection,
    clickSelection, beginSelectionDrag, continueSelectionDrag, helperToggle,
    beginSelectionLongPress, moveSelectionLongPress, takeLongPressContextMenu, takeLongPressClick,
  } = rowCtx;

  return (
    <>
      {(pinnedSessions.length > 0 || draggedUnpinnedChatKeys.length > 0) && (
        <SidebarChatDropZone
          draggedChatKeys={draggedUnpinnedChatKeys}
          disabled={selectionBusyAction !== null}
          contents
          onDropChats={(chatKeys) => {
            folders.setPinnedOrder([
              ...chatKeys,
              ...pinKeysInOrder,
              ...folders.pinnedOrder,
            ]);
            void pinChats(chatKeys);
            setDraggedChatKeys([]);
            setPinnedDropTarget(null);
            if (selectionMode) clearSelection();
          }}
        >
          <div data-push-header className={`sticky ${selectionMode ? "top-[calc(var(--sidebar-list-top-h,0px)+2.75rem)]" : "top-[var(--sidebar-list-top-h,0px)]"} z-10 ${SIDEBAR_GROUP_HEADER} [&>*]:opacity-[var(--push-fade,1)]`}>
            <button
              type="button"
              data-sidebar-touch-target
              onClick={() => {
                navigate("/search?scope=sessions&pinned=1");
                onNavigate?.();
              }}
              className={SIDEBAR_GROUP_HEADING}
            >
              {filterAgentName ? <>Pinned – {filterAgentName}</> : "Pinned"}
            </button>
            <div className="flex-1" aria-hidden="true" />
            <button
              type="button"
              data-sidebar-touch-target
              aria-expanded={folders.pinnedMode !== "minimized"}
              onClick={() => folders.setPinnedMode(nextPinnedMode)}
              title={nextPinnedMode === "expanded"
                ? "Show all pinned chats"
                : nextPinnedMode === "minimized"
                  ? "Hide pinned chats"
                  : "Show pinned chats"}
              className={SIDEBAR_GROUP_TOGGLE}
            >
              {pinnedModeLabel}
              {nextPinnedMode === "minimized"
                ? <ChevronUp className="w-3 h-3" aria-hidden="true" />
                : <ChevronDown className="w-3 h-3" aria-hidden="true" />}
            </button>
          </div>
          {pinnedSessions.length > 0 ? (
            <div>
            {visiblePins.map((s) => {
              const title = displayTitle(sessionTitle(s));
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
              // The open lead's helper list folds away from its own row here
              // too: a pinned lead draws the same mark and answers the same
              // click (lead-helper-collapse).
              const foldHelpers = !selectionMode && helperToggle && helperToggle.key === s.key.toLowerCase()
                ? helperToggle
                : null;
              const pinnedOrderPosition = pinnedDropTarget?.key === s.key
                ? pinnedDropTarget.position
                : null;
              if (rename.editingKey === s.key) {
                return (
                  <div key={s.key} className={chatRowRenameClassName(rowCtx.oneLine)}>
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
                    true,
                    (a) => onMenuAction(a, s.key, true, title),
                    [
                      ...pinnedPositionActions(s.key),
                      folderActionFor(s),
                      projectActionFor(s, isRunning),
                    ],
                    { includePicture: !rowCtx.oneLine && rowCtx.canChangePicture !== false },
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
              // Ctrl or Cmd click and the long press start selection with
              // this row (B40); never on the Engram chat.
              const startSelection = protectedSession ? null : () => { void beginSelectionMode(s.key); };
              return (
                <Fragment key={s.key}>
                <RowActionsContextMenu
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
                  draggable={canDragChat(s.key, isSelected)}
                  onDragStart={(event) => beginChatDrag(event, s.key, title, isSelected)}
                  onDragOver={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    event.dataTransfer.dropEffect = "move";
                    setPinnedDropTarget({ key: s.key, position });
                  }}
                  onDragLeave={(event) => {
                    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                    setPinnedDropTarget((current) => current?.key === s.key ? null : current);
                  }}
                  onDrop={(event) => {
                    if (
                      draggedChatKeys.length === 0
                      || draggedChatKeys.includes(s.key)
                    ) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const position = event.clientY < rect.top + rect.height / 2
                      ? "before"
                      : "after";
                    folders.setPinnedOrder(moveKeysAroundTarget(
                      folders.pinnedOrder,
                      pinKeysInOrder,
                      draggedChatKeys,
                      s.key,
                      position,
                    ));
                    void pinChats(draggedChatKeys);
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                    if (selectionMode) clearSelection();
                  }}
                  onDragEnd={() => {
                    setDraggedChatKeys([]);
                    setPinnedDropTarget(null);
                  }}
                  data-pinned-order-target={pinnedOrderPosition ?? undefined}
                  // Radix's handler on this element is the row's one
                  // context-menu handler; this only claims the contextmenu a
                  // touch long press raises (B40, B41).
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
                    oneLine: rowCtx.oneLine,
                  })}
                >
                  {pinnedOrderPosition ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-primary ${
                        pinnedOrderPosition === "before" ? "top-0" : "bottom-0"
                      }`}
                    />
                  ) : null}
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
                      event.preventDefault();
                      openSession(s.key, event.currentTarget);
                    } : undefined}
                    className={chatRowButtonClassName({ selectionMode, selectionDisabled, isActive, isUnread, oneLine: rowCtx.oneLine })}
                    title={selectionMode && isRunning ? `${title} — running` : title}
                    aria-current={!selectionMode && isActive ? "page" : undefined}
                    aria-expanded={foldHelpers ? foldHelpers.expanded : undefined}
                    aria-pressed={selectionMode ? isSelected : undefined}
                  >
                    <ChatRowBody
                      sessionKey={s.key}
                      title={title}
                      agentName={rowCtx.agentNameOf?.(s.agentId)}
                      {...chatRowContent(s)}
                      unreadCount={isUnread ? unreadCount : 0}
                      needsYou={rowCtx.needsYouKeys?.has(s.key.toLowerCase())}
                      pinned
                      oneLine={rowCtx.oneLine}
                      marks={<>
                        {hasLiveCall && <LiveCallBadge className={isActive ? "text-sidebar-primary-foreground" : undefined} />}
                        {foldHelpers && !foldHelpers.expanded ? <HiddenHelpersBadge count={foldHelpers.hiddenCount} /> : null}
                      </>}
                    />
                  </button>
                  {busy ? (
                    <span className={`absolute right-2 top-1/2 -translate-y-1/2 p-1 ${isActive ? "text-sidebar-primary-foreground/80" : "text-muted-foreground"}`}>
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
                      trigger={chatRowActionsTrigger(title, isActive)}
                    />
                  ) : null}
                </div>
                </RowActionsContextMenu>
                {teamRowsFor ? teamRowsFor(s.key) : null}
                </Fragment>
              );
            })}
            </div>
          ) : null}
        </SidebarChatDropZone>
      )}
    </>
  );
}
