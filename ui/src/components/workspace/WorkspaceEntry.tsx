import { useRef, useState } from "react";
import { Brain, Check, Cloud, Copy, Download, FileArchive, Folder, Loader2, Pencil, Scissors, ShieldCheck, Trash2 } from "lucide-react";
import type { WorkspaceDirEntry } from "@/gateway/jobsApi";
import { cn } from "@/lib/utils";
import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { fileKindIcon } from "@/components/workspace/fileTypes";

interface WorkspaceEntryProps {
  entry: WorkspaceDirEntry;
  compact?: boolean;
  downloading?: boolean;
  downloadingDir?: boolean;
  hasCloudMount?: boolean;
  onOpen: (entry: WorkspaceDirEntry) => void;
  onDownload: (entry: WorkspaceDirEntry) => void;
  onDownloadDir?: (entry: WorkspaceDirEntry) => void;
  onCloudClick?: (entry: WorkspaceDirEntry) => void;
  onDelete?: (entry: WorkspaceDirEntry) => void;
  onRename?: (entry: WorkspaceDirEntry, newName: string) => void;
  onCut?: (entry: WorkspaceDirEntry) => void;
  onCopy?: (entry: WorkspaceDirEntry) => void;
  isCut?: boolean;
  isSelected?: boolean;
  onToggleSelect?: (entry: WorkspaceDirEntry, shiftKey: boolean) => void;
  anySelected?: boolean; // true when any item in the list is selected
  isProtected?: boolean;
  /** Row can be dragged (move/copy). The explorer owns the drop logic. */
  draggable?: boolean;
  onDragStartEntry?: (entry: WorkspaceDirEntry, e: React.DragEvent) => void;
  /** Present on directory rows that accept dropped entries. */
  onDropOnEntry?: (entry: WorkspaceDirEntry, e: React.DragEvent) => void;
}

function formatSize(entry: WorkspaceDirEntry): string {
  if (entry.kind === "directory") {
    if (entry.childCount === undefined) return "";
    if (entry.childCount === 0) return "empty";
    // The column header already says Items, so the count stands alone.
    return entry.childCount.toLocaleString();
  }
  if (entry.size === undefined) return "";
  const b = entry.size;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const now = new Date();
  const diffMs = now.getTime() - dt.getTime();
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  if (diffDays === 0) {
    return dt.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  }
  if (diffDays < 365) {
    return dt.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  }
  return dt.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export default function WorkspaceEntry({
  entry,
  compact = false,
  downloading = false,
  downloadingDir = false,
  hasCloudMount = false,
  onOpen,
  onDownload,
  onDownloadDir,
  onCloudClick,
  onDelete,
  onRename,
  onCut,
  onCopy,
  isCut = false,
  isSelected = false,
  onToggleSelect,
  anySelected = false,
  isProtected = false,
  draggable = false,
  onDragStartEntry,
  onDropOnEntry,
}: WorkspaceEntryProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState(false);
  const menuClosedAtRef = useRef(0);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const startRename = () => {
    setMenuOpen(false);
    setRenameValue(entry.name);
    setRenaming(true);
    setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 50);
  };

  const commitRename = () => {
    const trimmed = renameValue.trim();
    setRenaming(false);
    if (trimmed && trimmed !== entry.name) {
      onRename?.(entry, trimmed);
    }
  };

  // One list of actions drives both the ⋮ dropdown and the right-click menu.
  const CloudActionIcon = ({ className }: { className?: string }) => (
    <Cloud className={cn(className, hasCloudMount && "text-primary")} />
  );
  const rowActions: RowAction[] = [];
  if (entry.kind === "file") {
    rowActions.push({
      key: "download",
      label: downloading ? "Downloading..." : "Download",
      icon: Download,
      disabled: downloading,
      onSelect: () => onDownload(entry),
    });
  }
  if (entry.kind === "directory" && onDownloadDir && (entry.childCount === undefined || entry.childCount > 0)) {
    rowActions.push({
      key: "download-zip",
      label: downloadingDir ? "Zipping..." : "Download as zip",
      icon: FileArchive,
      disabled: downloadingDir,
      onSelect: () => onDownloadDir(entry),
    });
  }
  if (entry.kind === "directory" && onCloudClick) {
    rowActions.push({
      key: "cloud",
      label: hasCloudMount ? "Edit cloud sync" : "Attach cloud folder",
      icon: CloudActionIcon,
      onSelect: () => onCloudClick(entry),
    });
  }
  const editGroupStart = rowActions.length;
  if (onRename) rowActions.push({ key: "rename", label: "Rename", icon: Pencil, onSelect: startRename });
  if (onCut) rowActions.push({ key: "cut", label: isCut ? "Cut (selected)" : "Cut", icon: Scissors, onSelect: () => onCut(entry) });
  if (onCopy) rowActions.push({ key: "copy", label: "Copy", icon: Copy, onSelect: () => onCopy(entry) });
  if (rowActions.length > editGroupStart && editGroupStart > 0) {
    rowActions[editGroupStart].separatorBefore = true;
  }
  if (onDelete) {
    rowActions.push({ key: "delete", label: "Delete", icon: Trash2, destructive: true, onSelect: () => onDelete(entry) });
  }

  // Uniform brand-indigo glyph per the Figma row spec; the shared kind
  // detection lives in fileTypes.ts so search results etc. match.
  const FileGlyph = fileKindIcon(entry.name);
  const entryGlyph = entry.kind === "directory" ? (
    hasCloudMount
      ? <Cloud className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
      : entry.name === "fold"
        ? <Brain className="h-4 w-4 shrink-0 text-brand-icon" aria-label="Indexed by Fold -- searchable across sessions" />
        : <Folder className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
  ) : (
    <FileGlyph className="h-4 w-4 shrink-0 text-brand-icon" />
  );

  if (renaming) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-accent/30">
        {onToggleSelect && <span className="w-4 shrink-0" />}
        {entryGlyph}
        <input
          ref={renameInputRef}
          type="text"
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          className="flex-1 min-w-0 bg-transparent text-sm text-foreground outline-none"
          onKeyDown={(e) => {
            if (e.key === "Enter") { e.preventDefault(); commitRename(); }
            if (e.key === "Escape") { setRenaming(false); }
          }}
          onBlur={commitRename}
        />
        {!compact && <span className="hidden w-20 md:inline flex-shrink-0" />}
        <span className={cn("hidden md:inline flex-shrink-0", compact ? "w-16" : "w-28")} />
        <span className="w-8 flex-shrink-0" />
        <span className="w-8 flex-shrink-0" />
      </div>
    );
  }

  return (
    <RowActionsContextMenu
      items={rowActions}
      onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); }}
    >
    <div
      className={`group flex items-center gap-2 px-3 py-2 border-b border-border last:border-b-0 hover:bg-accent transition-colors cursor-pointer ${menuOpen ? "bg-accent" : ""} ${isCut ? "opacity-60" : ""} ${isSelected ? "bg-accent/60" : ""} ${dropTarget ? "bg-primary/10 ring-1 ring-inset ring-primary" : ""}`}
      onClick={() => { if (menuOpen || Date.now() - menuClosedAtRef.current < 200) return; onOpen(entry); }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(entry); } }}
      draggable={draggable}
      onDragStart={onDragStartEntry ? (e) => onDragStartEntry(entry, e) : undefined}
      {...(entry.kind === "directory" && onDropOnEntry
        ? {
            onDragOver: (e: React.DragEvent) => {
              // Internal entry drags only -- OS file drags belong to the upload drop zone.
              if (Array.from(e.dataTransfer.types).includes("Files")) return;
              e.preventDefault();
              e.stopPropagation();
              setDropTarget(true);
            },
            onDragLeave: () => setDropTarget(false),
            onDrop: (e: React.DragEvent) => {
              if (Array.from(e.dataTransfer.types).includes("Files")) return;
              e.preventDefault();
              e.stopPropagation();
              setDropTarget(false);
              onDropOnEntry(entry, e);
            },
          }
        : {})}
    >
      {/* Checkbox (visible on hover or when any item is selected) */}
      {onToggleSelect && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onToggleSelect(entry, e.shiftKey); }}
          className="shrink-0 flex items-center justify-center self-stretch -my-2 -ml-3 pl-3 pr-1 cursor-pointer"
          aria-label={isSelected ? "Deselect" : "Select"}
        >
          <span className={`flex items-center justify-center w-4 h-4 rounded border transition-colors ${
            isSelected
              ? "bg-primary border-primary text-primary-foreground"
              : anySelected
                ? "border-foreground/40 bg-background hover:border-primary"
                : "border-transparent bg-transparent opacity-0 group-hover:opacity-100 group-hover:border-foreground/40 group-hover:bg-background"
          }`}>
            {isSelected && <Check className="h-3 w-3" />}
          </span>
        </button>
      )}

      {/*
       * Figma row spec — every icon renders in the brand-indigo
       * `text-brand-icon` family so the file list reads as one
       * cohesive surface instead of a multi-coloured legend. We keep
       * the per-file-type glyph (FileImage/FileVideo/…) so the kind
       * is still scannable, but the colour is uniform. Folder icons
       * get `fill="currentColor"` to match the filled folder look
       * in the design.
       */}
      <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
        {isCut ? <Scissors className="h-4 w-4 shrink-0 text-brand-icon" /> : entryGlyph}
        <span className="truncate text-sm font-semibold text-foreground">{entry.name}</span>
        {isProtected && <ShieldCheck className="h-3 w-3 shrink-0 text-muted-foreground/50" />}
      </div>

      {!compact && (
        <span className="hidden w-20 text-right text-xs text-muted-foreground md:inline flex-shrink-0">
          {formatSize(entry)}
        </span>
      )}

      <span
        className={cn(
          "hidden text-right text-xs text-muted-foreground md:inline flex-shrink-0",
          compact ? "w-16" : "w-28",
        )}
        title={new Date(entry.modifiedAt).toLocaleString()}
      >
        {formatDate(entry.modifiedAt)}
      </span>

      {/*
       * Per-row Download — visible on every row (Figma spec). Files
       * use `onDownload`; directories use `onDownloadDir` when
       * available (named workspaces only — job/transient workspaces
       * don't support directory zip). Disabled while a download for
       * THIS entry is in flight so double-clicks don't fire twice.
       */}
      {/* A row with nothing to download keeps the slot, so its count and date line up with the rest. */}
      {(entry.kind === "file" || (entry.kind === "directory" && onDownloadDir && (entry.childCount === undefined || entry.childCount > 0))) ? (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (entry.kind === "file") onDownload(entry);
            else onDownloadDir?.(entry);
          }}
          disabled={entry.kind === "file" ? downloading : downloadingDir}
          className="shrink-0 inline-flex items-center justify-center w-8 h-8 rounded-full text-brand-icon hover:bg-brand-icon/10 transition-colors disabled:opacity-50 cursor-pointer"
          title={entry.kind === "file" ? "Download" : "Download as zip"}
          aria-label={entry.kind === "file" ? `Download ${entry.name}` : `Download ${entry.name} as zip`}
        >
          {(entry.kind === "file" ? downloading : downloadingDir) ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Download className="h-4 w-4" strokeWidth={2.25} />
          )}
        </button>
      ) : (
        <span className="w-8 shrink-0" data-testid="download-slot" />
      )}

      <div className="w-8 flex items-center justify-center flex-shrink-0">
        <RowActionsDropdown
          items={rowActions}
          open={menuOpen}
          onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); setMenuOpen(open); }}
          triggerClassName={menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"}
          ariaLabel={`Actions for ${entry.name}`}
        />
      </div>
    </div>
    </RowActionsContextMenu>
  );
}
