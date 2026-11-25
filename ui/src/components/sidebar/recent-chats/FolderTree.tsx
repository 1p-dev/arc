import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronRight, Folder, FolderPlus, Loader2, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import {
  RowActionsContextMenu,
  RowActionsDropdown,
  type RowAction,
} from "@/components/RowActionsMenu";
import {
  groupFoldersByParent,
  chatFolderRef,
  MAX_FOLDER_NAME_LENGTH,
  orderedFolderRows,
  reorderFolders,
  subtreeIds,
  type ChatFolder,
  type ChatFolderStats,
  type UseChatFolders,
} from "@/hooks/useChatFolders";
import { SIDEBAR_ROW_DOTS_FOCUS } from "./list-classes";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";

// Recursive folder tree for the sidebar: nestable folders with a collapse
// toggle, an inline name editor shared by "new folder" and "rename", and a
// per-folder actions menu. Wrapped in an ErrorBoundary so a render fault in one
// node drops the folders section instead of blanking the sidebar.
//
// The host owns chat rows -- pass `renderChatRow` and folderId -> rows.

export interface FolderTreeHandle {
  /** Open the inline editor for a new top-level folder. */
  beginNew: (forChat?: string) => void;
}

export interface FolderTreeProps<Row> {
  folders: UseChatFolders;
  /** Chats grouped by the folder they are assigned to. */
  rowsByFolder: Map<string, Row[]>;
  renderChatRow: (row: Row, depthPadding: number) => ReactNode;
  /** Session keys currently being dragged from sidebar chat rows. */
  draggedChatKeys?: readonly string[];
  /** Resolve the authoritative owner carried by a loaded sidebar row. */
  projectIdForChat?: (sessionKey: string) => string | undefined;
  onDropChats?: (chatKeys: readonly string[], folderId: string) => void;
  /** Folder containing the currently open chat. */
  activeFolderId?: string | null;
  /** Exact subtree counts, calculated independently of loaded chat pages. */
  folderStats?: Readonly<Record<string, ChatFolderStats>>;
  folderPages?: Readonly<Record<string, FolderPageStatus>>;
  onFolderVisible?: (folderId: string) => void;
  onLoadMore?: (folderId: string) => void;
  renderUnreadBadge?: (count: number) => ReactNode;
  /** Keep the tree visible, but suppress create, rename, move, and delete controls. */
  managementDisabled?: boolean;
  /** Used only to disambiguate duplicate folder names in accessible names. */
  folderOwnerNames?: ReadonlyMap<string, string>;
}

export interface FolderPageStatus {
  loaded: boolean;
  loading: boolean;
  hasMore: boolean;
}

type FolderDraft =
  | { mode: "new"; forChat?: string; parentId: string | null; value: string }
  | { mode: "rename"; id: string; value: string };

const SETTLE_MS = 250;
const FOLDER_DRAG_TYPE = "application/x-player-one-sidebar-folder";
type FolderDropPosition = "before" | "inside" | "after";

function getFolderDropPosition(clientY: number, rect: DOMRect): FolderDropPosition {
  const offset = clientY - rect.top;
  if (offset < rect.height * 0.25) return "before";
  if (offset > rect.height * 0.75) return "after";
  return "inside";
}

function canNestFolder(folders: ChatFolder[], folderId: string, parentId: string): boolean {
  const folder = folders.find((candidate) => candidate.id === folderId);
  if (
    !folder
    || !sameFolderOwner(folderId, parentId)
    || folderId === parentId
    || folder.parentId === parentId
  ) return false;
  return !subtreeIds(folders, folderId).has(parentId);
}

function sameFolderOwner(firstId: string, secondId: string): boolean {
  const first = chatFolderRef(firstId);
  const second = chatFolderRef(secondId);
  if (!first && !second) return true;
  return !!first && !!second && first.projectId === second.projectId;
}

function FolderPageTrigger({
  loading,
  quiet = false,
  onVisible,
}: {
  loading: boolean;
  /** A sentinel only: no height and no spinner. The first page of a folder
   *  loads this way, because a spinner that takes a row's height and then
   *  goes (an empty folder, or rows arriving a moment later) bounced the
   *  whole list on every page change (operator, 2026-09-16). Loading more
   *  below existing rows keeps the spinner: nothing sits under it to move. */
  quiet?: boolean;
  onVisible: () => void;
}) {
  const targetRef = useRef<HTMLDivElement>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;

  useEffect(() => {
    const target = targetRef.current;
    if (!target) return;
    if (typeof IntersectionObserver === "undefined") {
      onVisibleRef.current();
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onVisibleRef.current();
      },
      { rootMargin: "240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [loading]);

  if (quiet) {
    return <div ref={targetRef} className="h-px w-full" aria-hidden="true" />;
  }
  return (
    <div
      ref={targetRef}
      className="flex h-6 items-center justify-center text-muted-foreground"
      aria-live="polite"
    >
      {loading ? (
        <>
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Loading more chats</span>
        </>
      ) : null}
    </div>
  );
}

function FolderTreeInner<Row>(
  {
    folders,
    rowsByFolder,
    renderChatRow,
    draggedChatKeys = [],
    projectIdForChat,
    onDropChats,
    activeFolderId = null,
    folderStats = {},
    folderPages = {},
    onFolderVisible,
    onLoadMore,
    renderUnreadBadge,
    managementDisabled = false,
    folderOwnerNames = new Map(),
  }: FolderTreeProps<Row>,
  ref: React.ForwardedRef<FolderTreeHandle>,
) {
  const [draft, setDraft] = useState<FolderDraft | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const [draggedFolderId, setDraggedFolderId] = useState<string | null>(null);
  const [folderDropTarget, setFolderDropTarget] = useState<{
    id: string;
    position: FolderDropPosition;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter commits then unmounts the input, whose blur fires a second commit.
  // createFolder is not idempotent, so guard the double-fire.
  const committedRef = useRef(false);
  // See useInlineRename: a draft opened from a closing dropdown gets a spurious
  // focus-steal blur. Ignore blurs inside the settling window.
  const draftAtRef = useRef(0);

  useEffect(() => {
    if (draggedChatKeys.length === 0) setDropTargetId(null);
  }, [draggedChatKeys.length]);

  const beginNew = (forChat?: string, parentId: string | null = null) => {
    if (managementDisabled) return;
    if (parentId && folders.folders.find((folder) => folder.id === parentId)?.collapsed) {
      folders.toggleCollapsed(parentId);
    }
    committedRef.current = false;
    draftAtRef.current = Date.now();
    setDraft({ mode: "new", forChat, parentId, value: "" });
    setTimeout(() => inputRef.current?.focus(), 50);
  };
  const beginRename = (id: string, current: string) => {
    if (managementDisabled) return;
    committedRef.current = false;
    draftAtRef.current = Date.now();
    setDraft({ mode: "rename", id, value: current });
    setTimeout(() => inputRef.current?.select(), 50);
  };

  useImperativeHandle(ref, () => ({ beginNew: (forChat?: string) => beginNew(forChat, null) }));

  if (managementDisabled && draft !== null) {
    committedRef.current = true;
    setDraft(null);
  }

  const commit = () => {
    if (committedRef.current) {
      setDraft(null);
      return;
    }
    const name = draft?.value.trim();
    if (draft && name) {
      committedRef.current = true;
      if (draft.mode === "new") folders.createFolder(name, draft.forChat, draft.parentId);
      else folders.renameFolder(draft.id, name);
    }
    setDraft(null);
  };
  const cancel = () => {
    committedRef.current = true;
    setDraft(null);
  };
  const onInputBlur = () => {
    if (Date.now() - draftAtRef.current < SETTLE_MS) {
      setTimeout(() => inputRef.current?.focus(), 0);
      return;
    }
    commit();
  };

  const byParent = useMemo(
    () => groupFoldersByParent(folders.folders),
    [folders.folders],
  );
  const rootFolders = byParent.get(null) ?? [];
  const activeFolderIds = useMemo(() => {
    const selected = new Set<string>();
    const byId = new Map(folders.folders.map((folder) => [folder.id, folder]));
    let currentId = activeFolderId;
    while (currentId && !selected.has(currentId)) {
      selected.add(currentId);
      currentId = byId.get(currentId)?.parentId ?? null;
    }
    return selected;
  }, [activeFolderId, folders.folders]);

  // Pre-order flat list with depth, so "Move folder to" shows nesting.
  const ordered = useMemo(
    () => orderedFolderRows(folders.folders).map(({ folder, depth }) => ({
      id: folder.id,
      name: folder.name,
      depth,
    })),
    [folders.folders],
  );
  const duplicateFolderNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const folder of folders.folders) {
      const key = folder.name.toLocaleLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [folders.folders]);

  const nameInput = (placeholder?: string) => (
    <input
      ref={inputRef}
      value={draft?.value ?? ""}
      onChange={(e) => setDraft((d) => (d ? { ...d, value: e.target.value } : d))}
      onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") cancel(); }}
      onBlur={onInputBlur}
      autoFocus
      maxLength={MAX_FOLDER_NAME_LENGTH}
      placeholder={placeholder}
      className="w-full text-sm bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
    />
  );

  // `seen` guards a malformed data cycle so recursion always terminates.
  const renderNode = (f: ChatFolder, depth: number, seen: Set<string>): ReactNode => {
    if (seen.has(f.id)) return null;
    const nextSeen = new Set(seen).add(f.id);
    const owner = chatFolderRef(f.id);
    const ownerName = owner ? folderOwnerNames.get(owner.projectId) : undefined;
    const accessibleFolderName = (
      (duplicateFolderNames.get(f.name.toLocaleLowerCase()) ?? 0) > 1
      && ownerName
    ) ? `${f.name}, ${ownerName}` : f.name;
    const items = rowsByFolder.get(f.id) ?? [];
    const children = byParent.get(f.id) ?? [];
    const stats = folderStats[f.id] ?? {
      chatCount: items.length,
      unreadCount: 0,
    };
    const page = folderPages[f.id] ?? {
      loaded: false,
      loading: false,
      hasMore: false,
    };
    const isRenaming = draft?.mode === "rename" && draft.id === f.id;
    const isAddingSub = draft?.mode === "new" && draft.parentId === f.id;
    // A folder row is the demo's 30px, 13px row (private-repo/1p/plans/ui-shell/ B37): its
    // chevron sits in the nav rows' 16px icon column, so its name starts on
    // the nav labels' edge, and a chat filed in it starts there too.
    const headPad = depth * 12;
    const rowPad = headPad + 26;
    // Hide move targets that would cycle (the hook rejects them too).
    const forbidden = subtreeIds(folders.folders, f.id);
    const otherFolders = ordered.filter((o) => (
      !forbidden.has(o.id) && sameFolderOwner(f.id, o.id)
    ));
    const siblings = ([...byParent.values()].find(
      (group) => group.some((folder) => folder.id === f.id),
    ) ?? []).filter((folder) => sameFolderOwner(f.id, folder.id));
    const siblingIndex = siblings.findIndex((folder) => folder.id === f.id);
    const moveTargets: Array<{ id: string | null; name: string; depth: number }> = [
      ...(f.parentId ? [{ id: null, name: "Top level", depth: 0 }] : []),
      ...otherFolders.filter((folder) => folder.id !== f.parentId),
    ];
    const folderActions: RowAction[] = [
      {
        key: "new-subfolder",
        label: "New subfolder",
        icon: FolderPlus,
        onSelect: () => beginNew(undefined, f.id),
      },
      {
        key: "rename-folder",
        label: "Rename",
        icon: Pencil,
        onSelect: () => beginRename(f.id, f.name),
      },
      {
        key: "move-folder-up",
        label: "Move up",
        icon: ArrowUp,
        separatorBefore: true,
        disabled: siblingIndex <= 0,
        onSelect: () => folders.reorderFolder(
          f.id,
          siblings[siblingIndex - 1].id,
          "before",
        ),
      },
      {
        key: "move-folder-down",
        label: "Move down",
        icon: ArrowDown,
        disabled: siblingIndex < 0 || siblingIndex >= siblings.length - 1,
        onSelect: () => folders.reorderFolder(
          f.id,
          siblings[siblingIndex + 1].id,
          "after",
        ),
      },
      ...(moveTargets.length > 0 ? [{
        key: "move-folder",
        label: "Move folder to",
        icon: Folder,
        separatorBefore: true,
        submenuArrow: true,
        submenuClassName: "w-48",
        submenu: (closeMenu: () => void) => (
          <div>
            {moveTargets.map((target) => (
              <button
                key={target.id ?? "top-level"}
                type="button"
                onClick={() => {
                  folders.moveFolder(f.id, target.id);
                  closeMenu();
                }}
                className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent"
                style={{ paddingLeft: 8 + target.depth * 12 }}
              >
                {target.id === null
                  ? <X className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  : <Folder className="h-3.5 w-3.5 shrink-0 text-brand-icon" aria-hidden="true" />}
                <span className="truncate">{target.name}</span>
              </button>
            ))}
          </div>
        ),
      }] satisfies RowAction[] : []),
      {
        key: "delete-folder",
        label: "Delete folder",
        icon: Trash2,
        destructive: true,
        separatorBefore: true,
        onSelect: () => folders.deleteFolder(f.id),
      },
    ];
    const moveableChatKeys = draggedChatKeys.filter((chatKey) => {
      const projectId = projectIdForChat?.(chatKey);
      return !projectId || folders.folderOf(chatKey, projectId) !== f.id;
    });
    const hasDraggedChats = draggedChatKeys.length > 0;
    const acceptingDrop = moveableChatKeys.length > 0;
    const isDropTarget = dropTargetId === f.id;
    const isActive = (
      !managementDisabled
      && activeFolderIds.has(f.id)
      && !!f.collapsed
    );
    const folderOrderPosition = folderDropTarget?.id === f.id
      ? folderDropTarget.position
      : null;
    const isFolderNestTarget = folderOrderPosition === "inside";

    return (
      <div
        key={f.id}
        className="group/fold"
        data-folder-drop-zone={f.id}
        onDragEnter={(event) => {
          if (!hasDraggedChats) return;
          event.preventDefault();
          event.stopPropagation();
          setDropTargetId(acceptingDrop ? f.id : null);
        }}
        onDragOver={(event) => {
          if (!hasDraggedChats) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = acceptingDrop ? "move" : "none";
          setDropTargetId(acceptingDrop ? f.id : null);
        }}
        onDragLeave={(event) => {
          if (!hasDraggedChats) return;
          event.stopPropagation();
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDropTargetId((current) => current === f.id ? null : current);
        }}
        onDrop={(event) => {
          if (!hasDraggedChats) return;
          event.preventDefault();
          event.stopPropagation();
          setDropTargetId(null);
          if (!acceptingDrop) return;
          if (onDropChats) onDropChats(moveableChatKeys, f.id);
          else folders.assignChats(moveableChatKeys, f.id);
        }}
      >
        <RowActionsContextMenu items={managementDisabled || isRenaming ? [] : folderActions}>
          <div
            data-folder-id={f.id}
            data-drop-target={isDropTarget || undefined}
            data-folder-order-target={folderOrderPosition ?? undefined}
            draggable={!managementDisabled && !isRenaming}
            onDragStart={(event) => {
              if (managementDisabled || isRenaming) {
                event.preventDefault();
                return;
              }
              setDraggedFolderId(f.id);
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData(FOLDER_DRAG_TYPE, f.id);
              event.dataTransfer.setData("text/plain", f.name);
            }}
            onDragOver={(event) => {
              if (!draggedFolderId || draggedFolderId === f.id) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              const position = getFolderDropPosition(event.clientY, rect);
              const canMove = sameFolderOwner(draggedFolderId, f.id) && (position === "inside"
                ? canNestFolder(folders.folders, draggedFolderId, f.id)
                : reorderFolders(
                  folders.folders,
                  draggedFolderId,
                  f.id,
                  position,
                ) !== folders.folders);
              event.dataTransfer.dropEffect = canMove ? "move" : "none";
              setFolderDropTarget(canMove ? { id: f.id, position } : null);
            }}
            onDragLeave={(event) => {
              if (!draggedFolderId) return;
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setFolderDropTarget((current) => current?.id === f.id ? null : current);
            }}
            onDrop={(event) => {
              if (!draggedFolderId || draggedFolderId === f.id) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              const position = getFolderDropPosition(event.clientY, rect);
              if (!sameFolderOwner(draggedFolderId, f.id)) {
                setFolderDropTarget(null);
                setDraggedFolderId(null);
                return;
              }
              if (position === "inside") {
                if (canNestFolder(folders.folders, draggedFolderId, f.id)) {
                  folders.moveFolder(draggedFolderId, f.id);
                }
              } else {
                folders.reorderFolder(draggedFolderId, f.id, position);
              }
              setFolderDropTarget(null);
              setDraggedFolderId(null);
            }}
            onDragEnd={() => {
              setFolderDropTarget(null);
              setDraggedFolderId(null);
            }}
            data-sidebar-navigation-row
            className={`group/folder-row relative flex h-8 items-center rounded-[9px] py-px bg-clip-content pr-[9px] transition-colors ${
              isDropTarget
                ? "bg-primary/10 ring-1 ring-inset ring-primary/30"
                : isFolderNestTarget
                  ? "bg-primary/10 ring-1 ring-inset ring-primary/40"
                : isActive
                  ? "bg-sidebar-primary"
                  : "hover:bg-sidebar-accent has-[[data-state=open]]:bg-sidebar-accent"
            } ${draggedFolderId === f.id ? "select-none opacity-70" : ""
            }`}
            style={{ paddingLeft: headPad }}
          >
            {folderOrderPosition && folderOrderPosition !== "inside" ? (
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute left-2 right-2 z-10 h-0.5 rounded-full bg-primary ${
                  folderOrderPosition === "before" ? "top-0" : "bottom-0"
                }`}
              />
            ) : null}
            {isRenaming ? (
              <div className="flex-1 min-w-0">{nameInput()}</div>
            ) : (
              <>
              <button
                type="button"
                data-sidebar-touch-target
                onClick={() => folders.toggleCollapsed(f.id)}
                aria-expanded={!f.collapsed}
                aria-label={accessibleFolderName === f.name ? undefined : accessibleFolderName}
                // The corner the keyboard ring follows, drawn inside the row
                // as on a chat row (index.css, [data-sidebar-navigation-row]).
                className={`flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-[8px] pl-[9px] text-left text-sm font-normal transition-colors ${
                  isActive ? "font-medium text-sidebar-primary-foreground" : "text-sidebar-foreground"
                }`}
              >
                <ChevronRight
                  className={`mx-px h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${f.collapsed ? "" : "rotate-90"}`}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                <span className="text-[11px] font-normal tabular-nums text-muted-foreground">{stats.chatCount}</span>
                {renderUnreadBadge?.(stats.unreadCount)}
              </button>
              {!managementDisabled ? (
                <RowActionsDropdown
                  items={folderActions}
                  modal={false}
                  side="right"
                  align="end"
                  ariaLabel={`${accessibleFolderName} folder actions`}
                  contentClassName="min-w-[160px]"
                  trigger={(
                  // Over the row's right end on hover, as a chat row's dots
                  // are, so the count keeps the pins' right edge at rest.
                  <button
                    type="button"
                    data-sidebar-touch-target
                    aria-label={`${accessibleFolderName} folder actions`}
                    onClick={(e) => e.stopPropagation()}
                    className={`absolute bottom-0 right-0 top-0 flex items-center rounded-r-[9px] bg-gradient-to-r from-transparent to-40% pl-5 pr-1.5 opacity-0 transition-opacity ${SIDEBAR_ROW_DOTS_FOCUS} focus-visible:opacity-100 group-hover/folder-row:opacity-100 data-[state=open]:opacity-100 ${
                      isActive
                        ? "to-sidebar-primary text-sidebar-primary-foreground/80 hover:text-sidebar-primary-foreground"
                        : "to-sidebar-accent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span className="rounded-full p-0.5"><MoreHorizontal className="w-3.5 h-3.5" aria-hidden="true" /></span>
                  </button>
                  )}
                />
              ) : null}
              </>
            )}
          </div>
        </RowActionsContextMenu>
        <Collapsible open={!f.collapsed}>
          <CollapsibleContent>
            <div>
              {onFolderVisible && !page.loaded ? (
                <FolderPageTrigger
                  loading={page.loading}
                  quiet
                  onVisible={() => onFolderVisible(f.id)}
                />
              ) : null}
              {isAddingSub && (
                <div className="pr-2 py-0.5" style={{ paddingLeft: rowPad + 10 }}>
                  {nameInput("New subfolder name")}
                </div>
              )}
              {children.map((c) => renderNode(c, depth + 1, nextSeen))}
              {items.map((row) => renderChatRow(row, rowPad))}
              {onLoadMore && page.loaded && page.hasMore ? (
                <FolderPageTrigger
                  loading={page.loading}
                  onVisible={() => onLoadMore(f.id)}
                />
              ) : null}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    );
  };

  return (
    <ErrorBoundary label="sidebar-folders" fallback={null}>
      {draft?.mode === "new" && !draft.parentId && (
        <div className="px-[9px] py-0.5">{nameInput("New folder name")}</div>
      )}
      {rootFolders.map((f) => renderNode(f, 0, new Set()))}
    </ErrorBoundary>
  );
}

export const FolderTree = forwardRef(FolderTreeInner) as <Row>(
  props: FolderTreeProps<Row> & { ref?: React.ForwardedRef<FolderTreeHandle> },
) => ReturnType<typeof FolderTreeInner>;
