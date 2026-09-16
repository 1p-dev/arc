import { ChevronDown, ChevronUp, Loader2, MoreHorizontal, Pin } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { sessionTitle } from "@/components/session-helpers";
import { isEngramSession } from "@/lib/agent-detail-policy";
import { preserveSidebarComposerFocusFrame } from "@/lib/sidebar-navigation";
import { moveKeysAroundTarget, type useChatFolders } from "@/hooks/useChatFolders";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { SidebarChatDropZone } from "@/components/sidebar/recent-chats/SidebarChatDropZone";
import type { SidebarSelectionBusyAction } from "./SidebarChatSelectionControls";
import { LiveCallBadge } from "@/components/chat/LiveCallBadge";
import { HiddenHelpersBadge, SidebarChatSelectButton, UnreadCountBadge } from "./row-parts";
import { displayTitle, sessionRowActions } from "./session-rows";
import type { ChatRowContext } from "./ChatRow";
export type PinnedDropTarget = { key: string; position: "before" | "after" } | null;

/**
 * The pinned block at the top of the sidebar's chat list.
 *
 * It draws its own rows rather than reusing ChatRow: a pinned row carries the
 * reorder affordances (drag between rows, move up/down) that an ordinary row
 * has no use for. Everything the two forms DO share arrives as `rowCtx`, the
 * same object ChatRow takes, so the shared half stays in one place.
 */
export interface PinnedChatsSectionProps {
  rowCtx: ChatRowContext;
  pinnedSessions: TaggedSessionRow[];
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
  /** The team rows to slide open around a pinned row, the same function the
   *  recent list uses, so a pinned chat shows its team exactly as a recent
   *  one does (operator, 2026-09-16). Null when the row has none. */
  teamRowsFor?: (sessionKey: string, position: "above" | "below") => ReactNode;
  /** Lower-cased key of the open chat's root lead, when the open chat is one
   *  of its helpers: that pin is marked as the parent of the selection. */
  parentKey?: string | null;
}

export function PinnedChatsSection({
  rowCtx,
  pinnedSessions,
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
    onMenuAction, openSession, beginSelectionMode, clickSelection,
    beginSelectionDrag, continueSelectionDrag, helperToggle,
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
              ...pinnedSessions.map((session) => session.key),
              ...folders.pinnedOrder,
            ]);
            void pinChats(chatKeys);
            setDraggedChatKeys([]);
            setPinnedDropTarget(null);
            if (selectionMode) clearSelection();
          }}
        >
          <div data-push-header className={`sticky ${selectionMode ? "top-11" : "top-0"} z-10 flex items-center gap-2 px-2 pt-2 pb-0.5 bg-sidebar [&>*]:opacity-[var(--push-fade,1)]`}>
            <button
              type="button"
              data-sidebar-touch-target
              onClick={() => {
                navigate("/search?scope=sessions&pinned=1");
                onNavigate?.();
              }}
              className="text-[11px] font-medium text-muted-foreground uppercase tracking-wider whitespace-nowrap hover:text-foreground transition-colors"
            >
              {filterAgentName ? (
                <>Pinned <span className="ml-0.5 rounded border border-primary/40 px-1 py-px leading-none text-primary">{filterAgentName}</span></>
              ) : "Pinned"}
            </button>
            <div className="h-px flex-1 bg-sidebar-border" />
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
              className="flex items-center gap-0.5 text-[11px] font-normal text-muted-foreground/50 whitespace-nowrap hover:text-foreground transition-colors"
            >
              {pinnedModeLabel}
              {nextPinnedMode === "minimized"
                ? <ChevronUp className="w-3 h-3" aria-hidden="true" />
                : <ChevronDown className="w-3 h-3" aria-hidden="true" />}
            </button>
          </div>
          {pinnedSessions.length > 0 ? (
            <div className="space-y-0.5">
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
                  <div key={s.key} className="px-3 py-1.5">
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
                    true,
                    (a) => onMenuAction(a, s.key, true, title),
                    [
                      ...pinnedPositionActions(s.key),
                      folderActionFor(s),
                      projectActionFor(s, isRunning),
                    ],
                  );
              const contextActions = selectionMode
                ? (isSelected ? selectionActions : [])
                : actions;
              return (
                <Fragment key={s.key}>
                {teamRowsFor ? teamRowsFor(s.key, "above") : null}
                <RowActionsContextMenu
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
                      pinnedSessions.map((session) => session.key),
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
                >
                  {pinnedOrderPosition ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-primary ${
                        pinnedOrderPosition === "before" ? "top-0" : "bottom-0"
                      }`}
                    />
                  ) : null}
                  <SidebarChatSelectButton
                    title={title}
                    selectionMode={selectionMode}
                    selected={isSelected}
                    disabled={selectionDisabled}
                    active={isActive}
                    icon={(
                      <Pin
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
                    <span className="truncate flex-1">{title}</span>
                    {hasLiveCall && <LiveCallBadge className={isActive ? "text-sidebar-primary-foreground" : undefined} />}
                    {foldHelpers && !foldHelpers.expanded ? <HiddenHelpersBadge count={foldHelpers.hiddenCount} /> : null}
                    <UnreadCountBadge count={isUnread ? unreadCount : 0} />
                  </button>
                  {busyKeys.has(s.key) ? (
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
                {teamRowsFor ? teamRowsFor(s.key, "below") : null}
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
