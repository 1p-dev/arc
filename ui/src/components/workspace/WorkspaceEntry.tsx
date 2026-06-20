import { useRef, useState } from "react";
import { Brain, Check, Cloud, Copy, Download, FileArchive, FileAudio, FileImage, FileSpreadsheet, FileText, FileVideo, Folder, Loader2, MoreVertical, Pencil, Scissors, ShieldCheck, Trash2 } from "lucide-react";
import type { WorkspaceDirEntry } from "@/gateway/jobsApi";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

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
}

function formatSize(entry: WorkspaceDirEntry): string {
  if (entry.kind === "directory") {
    if (entry.childCount === undefined) return "";
    if (entry.childCount === 0) return "empty"; // shown in muted style below
    return entry.childCount === 1 ? "1 item" : `${entry.childCount} items`;
  }
  if (entry.size === undefined) return "";
  const b = entry.size;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "flac", "aac", "m4a", "opus", "weba"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "m4v", "mov", "avi", "mkv", "ogv", "webm"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "avif", "tiff", "tif"]);
const SPREADSHEET_EXTENSIONS = new Set(["xlsx", "xls", "csv", "ods"]);
const DOCUMENT_EXTENSIONS = new Set(["pdf", "doc", "docx", "odt", "pptx", "ppt", "odp"]);

function isAudioFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return AUDIO_EXTENSIONS.has(ext);
}

function isVideoFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXTENSIONS.has(ext);
}

function isImageFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
}

function isSpreadsheetFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return SPREADSHEET_EXTENSIONS.has(ext);
}

function isDocumentFile(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return DOCUMENT_EXTENSIONS.has(ext);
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
}: WorkspaceEntryProps) {
  const [menuOpen, setMenuOpen] = useState(false);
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

  const hasMenu = true; // always show menu (rename/delete always available)

  if (renaming) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-accent/30">
        {onToggleSelect && <span className="w-4 shrink-0" />}
        {entry.kind === "directory" ? (
          hasCloudMount
            ? <Cloud className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
            : entry.name === "fold"
              ? <Brain className="h-4 w-4 shrink-0 text-brand-icon" aria-label="Indexed by Fold -- searchable across sessions" />
              : <Folder className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
        ) : isVideoFile(entry.name) ? (
          <FileVideo className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isAudioFile(entry.name) ? (
          <FileAudio className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isImageFile(entry.name) ? (
          <FileImage className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isSpreadsheetFile(entry.name) ? (
          <FileSpreadsheet className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isDocumentFile(entry.name) ? (
          <FileText className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : (
          <FileText className="h-4 w-4 shrink-0 text-brand-icon" />
        )}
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
      </div>
    );
  }

  return (
    <div
      className={`group flex items-center gap-2 px-3 py-2 border-b border-border last:border-b-0 hover:bg-accent transition-colors cursor-pointer ${menuOpen ? "bg-accent" : ""} ${isCut ? "opacity-60" : ""} ${isSelected ? "bg-accent/60" : ""}`}
      onClick={() => { if (menuOpen || Date.now() - menuClosedAtRef.current < 200) return; onOpen(entry); }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(entry); } }}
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
        {isCut ? (
          <Scissors className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : entry.kind === "directory" ? (
          hasCloudMount
            ? <Cloud className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
            : entry.name === "fold"
              ? <Brain className="h-4 w-4 shrink-0 text-brand-icon" aria-label="Indexed by Fold -- searchable across sessions" />
              : <Folder className="h-4 w-4 shrink-0 text-brand-icon" fill="currentColor" />
        ) : isVideoFile(entry.name) ? (
          <FileVideo className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isAudioFile(entry.name) ? (
          <FileAudio className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isImageFile(entry.name) ? (
          <FileImage className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isSpreadsheetFile(entry.name) ? (
          <FileSpreadsheet className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : isDocumentFile(entry.name) ? (
          <FileText className="h-4 w-4 shrink-0 text-brand-icon" />
        ) : (
          <FileText className="h-4 w-4 shrink-0 text-brand-icon" />
        )}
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
      {(entry.kind === "file" || (entry.kind === "directory" && onDownloadDir && (entry.childCount === undefined || entry.childCount > 0))) && (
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
      )}

      <div className="w-8 flex items-center justify-center flex-shrink-0">
        {hasMenu && (
          <DropdownMenu open={menuOpen} onOpenChange={(open) => { if (!open) menuClosedAtRef.current = Date.now(); setMenuOpen(open); }}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={`p-1 rounded-full cursor-pointer transition-colors text-muted-foreground hover:text-foreground hover:bg-accent-foreground/10 ${
                  menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                }`}
                onClick={(e) => e.stopPropagation()}
              >
                <MoreVertical className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {entry.kind === "file" && (
                <DropdownMenuItem disabled={downloading} onClick={() => onDownload(entry)}>
                  <Download className="h-3.5 w-3.5 mr-2" />
                  {downloading ? "Downloading..." : "Download"}
                </DropdownMenuItem>
              )}
              {entry.kind === "directory" && onDownloadDir && (entry.childCount === undefined || entry.childCount > 0) && (
                <DropdownMenuItem disabled={downloadingDir} onClick={() => onDownloadDir(entry)}>
                  <FileArchive className="h-3.5 w-3.5 mr-2" />
                  {downloadingDir ? "Zipping..." : "Download as zip"}
                </DropdownMenuItem>
              )}
              {entry.kind === "directory" && onCloudClick && (
                <DropdownMenuItem onClick={() => onCloudClick(entry)}>
                  <Cloud className={`h-3.5 w-3.5 mr-2 ${hasCloudMount ? "text-primary" : ""}`} />
                  {hasCloudMount ? "Edit cloud sync" : "Attach cloud folder"}
                </DropdownMenuItem>
              )}
              {(onRename || onCut || onCopy) && <DropdownMenuSeparator />}
              {onRename && (
                <DropdownMenuItem onClick={startRename}>
                  <Pencil className="h-3.5 w-3.5 mr-2" />
                  Rename
                </DropdownMenuItem>
              )}
              {onCut && (
                <DropdownMenuItem onClick={() => onCut(entry)}>
                  <Scissors className="h-3.5 w-3.5 mr-2" />
                  {isCut ? "Cut (selected)" : "Cut"}
                </DropdownMenuItem>
              )}
              {onCopy && (
                <DropdownMenuItem onClick={() => onCopy(entry)}>
                  <Copy className="h-3.5 w-3.5 mr-2" />
                  Copy
                </DropdownMenuItem>
              )}
              {onDelete && (
                <DropdownMenuItem
                  className="text-destructive focus:text-destructive"
                  onClick={() => onDelete(entry)}
                >
                  <Trash2 className="h-3.5 w-3.5 mr-2" />
                  Delete
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}
