import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Folder, FolderPlus, Loader2, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import {
  RowActionsContextMenu,
  RowActionsDropdown,
  type RowAction,
} from "@/components/RowActionsMenu";
import {
  groupFoldersByParent,
  MAX_FOLDER_NAME_LENGTH,
  orderedFolderRows,
  subtreeIds,
  type ChatFolder,
  type ChatFolderStats,
  type UseChatFolders,
} from "@/hooks/useChatFolders";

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
  onDropChats?: (chatKeys: readonly string[], folderId: string) => void;
  /** Exact subtree counts, calculated independently of loaded chat pages. */
  folderStats?: Readonly<Record<string, ChatFolderStats>>;
  folderPages?: Readonly<Record<string, FolderPageStatus>>;
  onFolderVisible?: (folderId: string) => void;
  onLoadMore?: (folderId: string) => void;
  renderUnreadBadge?: (count: number) => ReactNode;
  /** Keep the tree visible, but suppress create, rename, move, and delete controls. */
  managementDisabled?: boolean;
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

function FolderPageTrigger({
  loading,
  onVisible,
}: {
  loading: boolean;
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
    onDropChats,
    folderStats = {},
    folderPages = {},
    onFolderVisible,
    onLoadMore,
    renderUnreadBadge,
    managementDisabled = false,
  }: FolderTreeProps<Row>,
  ref: React.ForwardedRef<FolderTreeHandle>,
) {
  const [draft, setDraft] = useState<FolderDraft | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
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

  // Pre-order flat list with depth, so "Move folder to" shows nesting.
  const ordered = useMemo(
    () => orderedFolderRows(folders.folders).map(({ folder, depth }) => ({
      id: folder.id,
      name: folder.name,
      depth,
    })),
    [folders.folders],
  );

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
      className="w-full text-[13px] bg-sidebar-accent rounded px-2 py-1 outline-none ring-1 ring-primary"
    />
  );

  // `seen` guards a malformed data cycle so recursion always terminates.
  const renderNode = (f: ChatFolder, depth: number, seen: Set<string>): ReactNode => {
    if (seen.has(f.id)) return null;
    const nextSeen = new Set(seen).add(f.id);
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
    const headPad = depth * 12;
    const rowPad = headPad + 14;
    // Hide move targets that would cycle (the hook rejects them too).
    const forbidden = subtreeIds(folders.folders, f.id);
    const otherFolders = ordered.filter((o) => !forbidden.has(o.id));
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
    const moveableChatKeys = draggedChatKeys.filter(
      (chatKey) => folders.folderOf(chatKey) !== f.id,
    );
    const hasDraggedChats = draggedChatKeys.length > 0;
    const acceptingDrop = moveableChatKeys.length > 0;
    const isDropTarget = dropTargetId === f.id;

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
            className={`flex items-center gap-1.5 rounded-l-full pr-2 transition-colors ${
              isDropTarget ? "bg-primary/10 ring-1 ring-inset ring-primary/30" : ""
            }`}
            style={{ paddingLeft: headPad }}
          >
            {isRenaming ? (
              <div className="flex-1 min-w-0">{nameInput()}</div>
            ) : (
              <>
              <button
                onClick={() => folders.toggleCollapsed(f.id)}
                className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-left text-sm font-normal text-sidebar-foreground transition-colors hover:text-foreground"
              >
                <ChevronRight className={`w-4 h-4 shrink-0 text-brand-icon transition-transform ${f.collapsed ? "" : "rotate-90"}`} />
                <span className="min-w-0 flex-1 truncate">{f.name}</span>
                <span className="text-[10px] text-muted-foreground/50">{stats.chatCount}</span>
                {renderUnreadBadge?.(stats.unreadCount)}
              </button>
              {!managementDisabled ? (
                <RowActionsDropdown
                  items={folderActions}
                  modal={false}
                  side="right"
                  align="end"
                  ariaLabel={`${f.name} folder actions`}
                  contentClassName="min-w-[160px]"
                  trigger={(
                  <button
                    aria-label={`${f.name} folder actions`}
                    onClick={(e) => e.stopPropagation()}
                    className="opacity-0 group-hover/fold:opacity-100 data-[state=open]:opacity-100 text-muted-foreground hover:text-foreground p-0.5 transition-opacity"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                  </button>
                  )}
                />
              ) : null}
              </>
            )}
          </div>
        </RowActionsContextMenu>
        {!f.collapsed && (
          <div className="space-y-0.5">
            {onFolderVisible && !page.loaded ? (
              <FolderPageTrigger
                loading={page.loading}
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
        )}
      </div>
    );
  };

  return (
    <ErrorBoundary label="sidebar-folders" fallback={null}>
      {draft?.mode === "new" && !draft.parentId && (
        <div className="px-2 py-0.5">{nameInput("New folder name")}</div>
      )}
      {rootFolders.map((f) => renderNode(f, 0, new Set()))}
    </ErrorBoundary>
  );
}

export const FolderTree = forwardRef(FolderTreeInner) as <Row>(
  props: FolderTreeProps<Row> & { ref?: React.ForwardedRef<FolderTreeHandle> },
) => ReturnType<typeof FolderTreeInner>;
