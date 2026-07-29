import { forwardRef, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, Folder, FolderPlus, MoreHorizontal, Pencil, Trash2, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import {
  groupFoldersByParent,
  MAX_FOLDER_NAME_LENGTH,
  orderedFolderRows,
  subtreeIds,
  type ChatFolder,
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
  /** Keep the tree visible, but suppress create, rename, move, and delete controls. */
  managementDisabled?: boolean;
}

type FolderDraft =
  | { mode: "new"; forChat?: string; parentId: string | null; value: string }
  | { mode: "rename"; id: string; value: string };

const SETTLE_MS = 250;

function FolderTreeInner<Row>(
  { folders, rowsByFolder, renderChatRow, managementDisabled = false }: FolderTreeProps<Row>,
  ref: React.ForwardedRef<FolderTreeHandle>,
) {
  const [draft, setDraft] = useState<FolderDraft | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter commits then unmounts the input, whose blur fires a second commit.
  // createFolder is not idempotent, so guard the double-fire.
  const committedRef = useRef(false);
  // See useInlineRename: a draft opened from a closing dropdown gets a spurious
  // focus-steal blur. Ignore blurs inside the settling window.
  const draftAtRef = useRef(0);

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
    const isRenaming = draft?.mode === "rename" && draft.id === f.id;
    const isAddingSub = draft?.mode === "new" && draft.parentId === f.id;
    const headPad = depth * 12;
    const rowPad = headPad + 14;
    // Hide move targets that would cycle (the hook rejects them too).
    const forbidden = subtreeIds(folders.folders, f.id);
    const otherFolders = ordered.filter((o) => !forbidden.has(o.id));

    return (
      <div key={f.id} className="group/fold">
        <div className="flex items-center gap-1.5 pr-2" style={{ paddingLeft: headPad }}>
          {isRenaming ? (
            <div className="flex-1 min-w-0">{nameInput()}</div>
          ) : (
            <>
              <button
                onClick={() => folders.toggleCollapsed(f.id)}
                className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-left text-sm font-normal text-sidebar-foreground transition-colors hover:text-foreground"
              >
                <ChevronRight className={`w-4 h-4 shrink-0 text-brand-icon transition-transform ${f.collapsed ? "" : "rotate-90"}`} />
                <span className="truncate">{f.name}</span>
                <span className="text-[10px] text-muted-foreground/50">{items.length + children.length}</span>
              </button>
              {!managementDisabled ? <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <button
                    aria-label={`${f.name} folder actions`}
                    onClick={(e) => e.stopPropagation()}
                    className="opacity-0 group-hover/fold:opacity-100 data-[state=open]:opacity-100 text-muted-foreground hover:text-foreground p-0.5 transition-opacity"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                  </button>
                </DropdownMenuTrigger>
                {/* preventDefault stops the menu grabbing focus back off the
                    inline input it is about to open. */}
                <DropdownMenuContent
                  align="end"
                  side="right"
                  className="min-w-[160px]"
                  onCloseAutoFocus={(e) => e.preventDefault()}
                >
                  <DropdownMenuItem onClick={() => beginNew(undefined, f.id)}>
                    <FolderPlus className="w-3.5 h-3.5 mr-2" />New subfolder
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => beginRename(f.id, f.name)}>
                    <Pencil className="w-3.5 h-3.5 mr-2" />Rename
                  </DropdownMenuItem>
                  {(f.parentId || otherFolders.length > 0) && (
                    <>
                      <DropdownMenuSeparator />
                      <div className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Move folder to</div>
                      {f.parentId && (
                        <DropdownMenuItem onClick={() => folders.moveFolder(f.id, null)}>
                          <X className="w-3.5 h-3.5 mr-2" />Top level
                        </DropdownMenuItem>
                      )}
                      {otherFolders.map((o) => (
                        <DropdownMenuItem
                          key={o.id}
                          onClick={() => folders.moveFolder(f.id, o.id)}
                          style={{ paddingLeft: 8 + o.depth * 12 }}
                        >
                          <Folder className="w-3.5 h-3.5 mr-2 text-brand-icon shrink-0" />
                          <span className="truncate flex-1">{o.name}</span>
                        </DropdownMenuItem>
                      ))}
                    </>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => folders.deleteFolder(f.id)}
                    className="text-destructive focus:text-destructive"
                  >
                    <Trash2 className="w-3.5 h-3.5 mr-2" />Delete folder
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu> : null}
            </>
          )}
        </div>
        {!f.collapsed && (
          <div className="space-y-0.5">
            {isAddingSub && (
              <div className="pr-2 py-0.5" style={{ paddingLeft: rowPad + 10 }}>
                {nameInput("New subfolder name")}
              </div>
            )}
            {children.map((c) => renderNode(c, depth + 1, nextSeen))}
            {items.map((row) => renderChatRow(row, rowPad))}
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
