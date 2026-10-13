import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  useJobsApi,
  type WorkspaceDirEntry,
  type WorkspaceDirSummary,
  type WorkspaceMountPoint,
  type WorkspaceRef,
  type WorkspaceRemote,
  type WorkspaceSearchHit,
} from "@/gateway/jobsApi";
import { useClipboard } from "@/contexts/ClipboardContext";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import { Check, ChevronDown, ChevronUp, Clipboard, Copy, Download, FileText, FolderPlus, FolderUp, HardDrive, Loader2, Pencil, Scissors, Trash2, Upload } from "lucide-react";
import WorkspaceToolbar from "@/components/workspace/WorkspaceToolbar";
import WorkspaceEntry from "@/components/workspace/WorkspaceEntry";
import WorkspaceDropZone, { type DroppedFile } from "@/components/workspace/WorkspaceDropZone";
import WorkspaceFileModal from "@/components/workspace/WorkspaceFileModal";
import CloudFolderModal from "@/components/workspace/CloudFolderModal";
import { useBrowserBackStack } from "@/hooks/useBrowserBackStack";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { fileKindIcon } from "@/components/workspace/fileTypes";
import type { RowAction } from "@/components/RowActionsMenu";
import { mountPathRelation } from "@/components/workspace/cloudMountPaths";
import DownloadConfirmModal from "@/components/workspace/DownloadConfirmModal";
import { MissingFileOr } from "@/components/MissingFileNotice";

export interface WorkspaceExplorerHandle {
  triggerUpload: () => void;
  triggerCreateFolder: () => void;
  downloadCurrentDirAsZip: () => void;
  /** Navigate to a directory, or open a file (path with extension). `opts.line`
   *  scrolls the opened file's preview to that 1-indexed line (range when
   *  `lineEnd` is set) -- used by search-hit deep links. `opts.directory` says
   *  the path is a folder, so a dotted folder name is not taken for a file. */
  navigateTo: (path: string, opts?: { line?: number; lineEnd?: number; directory?: boolean }) => void;
  /** The files listed beside `path` in the folder on screen, in the listing's order: previous and next to step to. */
  fileNeighbours: (path: string) => { prev: WorkspaceDirEntry | null; next: WorkspaceDirEntry | null; index: number; count: number };
}

interface WorkspaceExplorerProps {
  // Job-scoped mode: jobId + workspaces[]
  jobId?: string;
  workspaces?: WorkspaceRef[];
  workspaceIndex?: number;
  // Named workspace mode: browse a top-level named workspace by id
  namedWorkspaceId?: string;
  mounts?: WorkspaceMountPoint[];
  remotes?: WorkspaceRemote[];
  onMountsChanged?: () => void;
  syncRevision?: number;
  mode?: "full" | "compact";
  className?: string;
  // External search: when provided, drives the server-side file search
  // instead of the internal query state. The parent controls the query.
  searchQuery?: string;
  onSearchClear?: () => void;
  // Toolbar control: when true, the built-in toolbar row is hidden (parent renders its own)
  hideToolbar?: boolean;
  // Selection change callback: fires with the current selection count
  onSelectionChange?: (count: number) => void;
  // Path change callback: fires with the current browsing path
  onPathChange?: (path: string) => void;
  /**
   * Open a file somewhere of the host's choosing instead of in the preview
   * modal. The Files tab beside the chat shows it in place of the listing
   * (planning/panels); everywhere else the modal opens as before.
   */
  onOpenFile?: (entry: WorkspaceDirEntry, line?: { start: number; end?: number } | null) => void;
  // Actions to render on the right side of the breadcrumb header bar
  headerActions?: React.ReactNode;
  // Workspace name shown before the path breadcrumb (e.g. "Default / folder")
  workspaceName?: string;
  // Initial path to navigate to when the explorer mounts
  initialPath?: string;
  // Protected paths: files/dirs that cannot be deleted, renamed, or moved
  protectedPaths?: string[];
  protectedExact?: string[];
}

/** Check whether a relative path is protected. Recursive paths match self + children; exact paths match self only. */
function isPathProtected(protectedPaths: string[] | undefined, protectedExact: string[] | undefined, relativePath: string): boolean {
  const hasRecursive = protectedPaths && protectedPaths.length > 0;
  const hasExact = protectedExact && protectedExact.length > 0;
  if (!hasRecursive && !hasExact) return false;
  const norm = relativePath.replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
  if (!norm) return false;
  if (hasRecursive) {
    for (const p of protectedPaths) {
      const pNorm = p.toLowerCase();
      if (norm === pNorm || norm.startsWith(pNorm + "/")) return true;
    }
  }
  if (hasExact) {
    for (const p of protectedExact) {
      if (norm === p.toLowerCase()) return true;
    }
  }
  return false;
}

function parentPath(path: string): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.slice(0, -1).join("/");
}

function fileDir(path: string): string {
  return parentPath(path);
}

function toWorkspacePath(currentPath: string, fileName: string): string {
  return currentPath ? `${currentPath}/${fileName}` : fileName;
}

function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i);
  }
  return bytes;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("Could not read selected file."));
        return;
      }
      const comma = reader.result.indexOf(",");
      resolve(comma >= 0 ? reader.result.slice(comma + 1) : reader.result);
    };
    reader.onerror = () => reject(new Error("Could not read selected file."));
    reader.readAsDataURL(file);
  });
}

const ERROR_MESSAGES: Record<string, string> = {
  workspace_dir_exists: "A folder with that name already exists.",
  workspace_file_exists: "A file with that name already exists.",
  workspace_path_not_directory: "That path is not a directory.",
  workspace_path_not_file: "That path is not a file.",
  workspace_file_too_large: "The file is too large to download.",
  workspace_upload_too_large: "The file is too large to upload.",
  workspace_zip_too_large: "The directory is too large to zip.",
  invalid_workspace_path: "Invalid file path.",
  invalid_name: "Invalid name.",
  name_exists: "That name is already taken.",
  invalid_destination: "Invalid destination.",
};

function friendlyError(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  return ERROR_MESSAGES[err.message] ?? err.message;
}

const WorkspaceExplorer = forwardRef<WorkspaceExplorerHandle, WorkspaceExplorerProps>(function WorkspaceExplorer({ jobId, workspaces, workspaceIndex, namedWorkspaceId, mounts, remotes, onMountsChanged, syncRevision, mode = "full", className, searchQuery: externalSearchQuery, onSearchClear, hideToolbar = false, onSelectionChange, onPathChange, onOpenFile, headerActions, workspaceName, initialPath, protectedPaths, protectedExact }: WorkspaceExplorerProps, ref) {
  const api = useJobsApi();
  const compact = mode === "compact";
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isNamed = Boolean(namedWorkspaceId);

  const [currentPath, setCurrentPath] = useState(initialPath ?? "");
  const [selectedWorkspaceIndex, setSelectedWorkspaceIndex] = useState(0);
  const [entries, setEntries] = useState<WorkspaceDirEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasExternalSearch = externalSearchQuery !== undefined;
  const [internalQuery, setInternalQuery] = useState("");
  const effectiveQuery = hasExternalSearch ? externalSearchQuery : internalQuery;
  const listContainerRef = useRef<HTMLDivElement | null>(null);

  // The search overlay is absolutely positioned over the list CONTENT, so if
  // the list was scrolled down the overlay's top sits above the viewport and
  // the results appear clipped under the header. Snap back when a search opens.
  useEffect(() => {
    if (effectiveQuery.trim()) listContainerRef.current?.scrollTo({ top: 0 });
  }, [effectiveQuery]);
  const [searching, setSearching] = useState(false);
  const [searchHits, setSearchHits] = useState<WorkspaceSearchHit[]>([]);
  const [downloadingPath, setDownloadingPath] = useState<string | null>(null);
  const [downloadingDirPath, setDownloadingDirPath] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [previewEntry, setPreviewEntry] = useState<WorkspaceDirEntry | null>(null);
  // Line range the preview should scroll to / highlight -- set only by
  // search-hit deep links (navigateTo with opts.line); any other open clears it.
  const [previewLine, setPreviewLine] = useState<{ start: number; end?: number } | null>(null);
  // Browser Back/Forward for the fullscreen file modal: opening or navigating to
  // a file pushes a same-URL history entry, so Back walks back through viewed
  // files (incl. relative-link hops) and a final Back closes the modal.
  const modalBack = useBrowserBackStack<WorkspaceDirEntry>({
    key: "aaModalPreview",
    onRestore: (entry) => {
      setPreviewEntry(entry);
      setPreviewLine(null);
    },
    onClose: () => {
      setPreviewEntry(null);
      setPreviewLine(null);
    },
  });
  const openPreviewEntry = useCallback((entry: WorkspaceDirEntry, line?: { start: number; end?: number } | null) => {
    // A host that shows files itself (the Files tab beside the chat) gets the file instead of the modal.
    if (onOpenFile && entry.kind === "file") {
      onOpenFile(entry, line ?? null);
      return;
    }
    modalBack.push(entry);
    setPreviewEntry(entry);
    setPreviewLine(line ?? null);
  }, [modalBack, onOpenFile]);
  const closePreviewModal = useCallback(() => {
    modalBack.reset();
    setPreviewEntry(null);
    setPreviewLine(null);
  }, [modalBack]);
  const pendingFileOpenRef = useRef<string | null>(null);
  const pendingOpenLineRef = useRef<{ start: number; end?: number } | null>(null);
  const [cloudEntry, setCloudEntry] = useState<WorkspaceDirEntry | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const { clipboard, setClipboard, clearClipboard } = useClipboard();
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const lastSelectedIndexRef = useRef<number>(-1);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Column sort state (persisted to localStorage)
  type SortKey = "name" | "size" | "date";
  type SortDir = "asc" | "desc";
  const SORT_KEYS: SortKey[] = ["name", "size", "date"];
  const SORT_DIRS: SortDir[] = ["asc", "desc"];
  const [sortKey, setSortKeyRaw] = useState<SortKey>(() => {
    const v = localStorage.getItem("workspace-sort-key");
    return v && SORT_KEYS.includes(v as SortKey) ? (v as SortKey) : "date";
  });
  const [sortDir, setSortDirRaw] = useState<SortDir>(() => {
    const v = localStorage.getItem("workspace-sort-dir");
    return v && SORT_DIRS.includes(v as SortDir) ? (v as SortDir) : "desc";
  });
  const setSortKey = useCallback((k: SortKey) => { setSortKeyRaw(k); localStorage.setItem("workspace-sort-key", k); }, []);
  const setSortDir = useCallback((d: SortDir | ((prev: SortDir) => SortDir)) => {
    setSortDirRaw((prev) => {
      const next = typeof d === "function" ? d(prev) : d;
      localStorage.setItem("workspace-sort-dir", next);
      return next;
    });
  }, []);

  // Derive clipboard entries that are cut/copied from the CURRENT workspace (for visual dimming)
  const clipboardWorkspaceId = clipboard?.sourceWorkspaceId ?? null;
  const clipboardEntries = clipboard?.entries ?? [];
  const clipboardMode = clipboard?.mode ?? null;
  const hasClipboard = clipboardEntries.length > 0;
  // Are we currently pasting into the source workspace? (same-workspace move)
  const isSameWorkspacePaste = hasClipboard && clipboardWorkspaceId === namedWorkspaceId;

  // Notify parent of selection changes
  useEffect(() => {
    onSelectionChange?.(selectedPaths.size);
    setConfirmingDelete(false);
  }, [selectedPaths.size, onSelectionChange]);

  // Notify parent of path changes
  useEffect(() => {
    onPathChange?.(currentPath);
  }, [currentPath, onPathChange]);

  const toggleSort = useCallback((key: SortKey) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "name" ? "asc" : "desc");
    }
  }, [sortKey, setSortDir, setSortKey]);

  const sortedEntries = useMemo(() => {
    const sorted = [...entries];
    sorted.sort((a, b) => {
      // Directories always before files
      if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
      let cmp = 0;
      switch (sortKey) {
        case "name":
          cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
          break;
        case "size": {
          const aVal = a.kind === "directory" ? (a.childCount ?? 0) : (a.size ?? 0);
          const bVal = b.kind === "directory" ? (b.childCount ?? 0) : (b.size ?? 0);
          cmp = aVal - bVal;
          break;
        }
        case "date":
          cmp = (a.modifiedAt || "").localeCompare(b.modifiedAt || "");
          break;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return sorted;
  }, [entries, sortKey, sortDir]);

  // Build a lookup: localSubPath -> mount, for the cloud icon
  const mountByPath = useMemo(() => {
    const map = new Map<string, WorkspaceMountPoint>();
    for (const m of mounts ?? []) {
      map.set(m.localSubPath ?? "", m);
    }
    return map;
  }, [mounts]);

  const jobWorkspaces = workspaces ?? [];
  const effectiveWorkspaceIndex = workspaceIndex ?? selectedWorkspaceIndex;
  const workspace = isNamed ? undefined : (jobWorkspaces[effectiveWorkspaceIndex] ?? jobWorkspaces[0]);
  const workspaceSelector = useMemo(() => ({ workspaceIndex: effectiveWorkspaceIndex }), [effectiveWorkspaceIndex]);

  useEffect(() => {
    if (isNamed) return;
    if (workspaceIndex !== undefined) return;
    if (selectedWorkspaceIndex < jobWorkspaces.length) return;
    setSelectedWorkspaceIndex(0);
  }, [isNamed, workspaceIndex, selectedWorkspaceIndex, jobWorkspaces.length]);

  // Track the last loaded path so we can avoid clearing entries on same-path refreshes
  const lastLoadedPathRef = useRef<string | null>(null);
  // Monotonic counter to discard results from stale loads when the path changes mid-flight
  const loadVersionRef = useRef(0);

  const loadDirectory = useCallback(async () => {
    const version = ++loadVersionRef.current;

    if (isNamed) {
      if (!namedWorkspaceId) { setEntries([]); setError("No workspace id."); return; }
      // Only clear entries when navigating to a different path (avoids flash on refresh)
      if (lastLoadedPathRef.current !== currentPath) setEntries([]);
      setLoading(true);
      setError(null);
      try {
        const result = await api.listNamedWorkspaceFiles(namedWorkspaceId, currentPath, false);
        if (loadVersionRef.current !== version) return; // stale — a newer load superseded us
        setEntries(result.entries);
        lastLoadedPathRef.current = currentPath;
      } catch (err) {
        if (loadVersionRef.current !== version) return;
        setEntries([]);
        setError(err instanceof Error ? err.message : "Unable to load workspace directory.");
      } finally {
        if (loadVersionRef.current === version) setLoading(false);
      }
      return;
    }

    if (!workspace) {
      setEntries([]);
      setError("No workspace configured for this job.");
      return;
    }

    if (workspace.provider !== "local") {
      setEntries([]);
      setError(`Workspace provider "${workspace.provider}" is not yet supported in the UI.`);
      return;
    }

    if (lastLoadedPathRef.current !== currentPath) setEntries([]);
    setLoading(true);
    setError(null);
    try {
      const result = await api.listWorkspace(jobId!, currentPath, false, workspaceSelector);
      if (loadVersionRef.current !== version) return;
      setEntries(result.entries);
      lastLoadedPathRef.current = currentPath;
    } catch (err) {
      if (loadVersionRef.current !== version) return;
      setEntries([]);
      setError(err instanceof Error ? err.message : "Unable to load workspace directory.");
    } finally {
      if (loadVersionRef.current === version) setLoading(false);
    }
  }, [api, currentPath, isNamed, jobId, namedWorkspaceId, workspace, workspaceSelector]);

  // Auto-open a file after directory loads (triggered by navigateTo with a file path)
  useEffect(() => {
    const pending = pendingFileOpenRef.current;
    if (!pending || entries.length === 0) return;
    const match = entries.find((e) => e.kind === "file" && e.name === pending);
    if (match) {
      pendingFileOpenRef.current = null;
      const line = pendingOpenLineRef.current;
      pendingOpenLineRef.current = null;
      openPreviewEntry(match, line);
    }
  }, [entries, openPreviewEntry]);

  useEffect(() => {
    setCurrentPath(initialPath ?? "");
    setSearchHits([]);
    if (!hasExternalSearch) setInternalQuery("");
    setSelectedPaths(new Set());
    lastSelectedIndexRef.current = -1;
    lastLoadedPathRef.current = null;
    // initialPath is the seed on workspace change; later updates shouldn't reset
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveWorkspaceIndex, namedWorkspaceId, hasExternalSearch]);

  useEffect(() => {
    setSearchHits([]);
    void loadDirectory();
  }, [loadDirectory]);

  // Live refresh: listen for workspace.files.updated directly so EVERY embed
  // stays fresh -- the right panel and job panel mount the explorer without a
  // syncRevision prop, so file changes (deletes from a preview, agent writes)
  // never reached them. Parents that do bump syncRevision for the same event
  // land inside the debounce window below and coalesce into one reload.
  const [eventRevision, setEventRevision] = useState(0);
  const eventWorkspaceId = isNamed ? namedWorkspaceId : workspace?.workspaceId;
  const onFilesEvent = useCallback((event: OrchestrationEvent) => {
    if (event.type !== "workspace.files.updated") return;
    // Job workspaces without a resolved workspaceId can't be matched
    // precisely; reload on any files event rather than risk a stale listing.
    if (eventWorkspaceId && event.workspaceId !== eventWorkspaceId) return;
    setEventRevision((r) => r + 1);
  }, [eventWorkspaceId]);
  useOrchestrationEvents(onFilesEvent);

  // Debounce revision-driven reloads so rapid-fire events (e.g. bulk delete)
  // don't cause N separate reloads. The timer must call the LATEST
  // loadDirectory through a ref: a navigation inside the debounce window
  // changes its identity, and firing the stale closure would fetch the OLD
  // path with a newer load version -- beating the new folder's response and
  // rendering the previous directory under the new breadcrumb.
  const combinedRevision = (syncRevision ?? 0) + eventRevision;
  const loadDirectoryRef = useRef(loadDirectory);
  useEffect(() => { loadDirectoryRef.current = loadDirectory; }, [loadDirectory]);
  const syncDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (combinedRevision === 0) return;
    if (syncDebounceRef.current) clearTimeout(syncDebounceRef.current);
    syncDebounceRef.current = setTimeout(() => { void loadDirectoryRef.current(); }, 150);
    return () => { if (syncDebounceRef.current) clearTimeout(syncDebounceRef.current); };
  }, [combinedRevision]);

  // Debounce external search query
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchGenerationRef = useRef(0);

  const onSearch = useCallback(async () => {
    const trimmed = effectiveQuery.trim();
    if (!trimmed) { setSearchHits([]); return; }

    const generation = ++searchGenerationRef.current;
    setSearching(true);
    try {
      let hits: WorkspaceSearchHit[];
      if (isNamed) {
        const result = await api.searchNamedWorkspaceFiles(namedWorkspaceId!, trimmed, currentPath, 100);
        hits = result.hits ?? [];
      } else {
        if (!workspace || workspace.provider !== "local") return;
        const result = await api.searchWorkspace(jobId!, trimmed, currentPath, 100, workspaceSelector);
        hits = result.hits ?? [];
      }
      if (generation === searchGenerationRef.current) {
        setSearchHits(hits);
      }
    } catch (err) {
      if (generation === searchGenerationRef.current) {
        setSearchHits([]);
        toast.error(friendlyError(err, "Unable to search workspace."));
      }
    } finally {
      if (generation === searchGenerationRef.current) {
        setSearching(false);
      }
    }
  }, [effectiveQuery, isNamed, namedWorkspaceId, api, currentPath, workspace, jobId, workspaceSelector]);

  // When external search query changes, debounce and trigger search
  useEffect(() => {
    if (!hasExternalSearch) return;
    if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    if (!externalSearchQuery.trim()) {
      setSearchHits([]);
      return;
    }
    searchDebounceRef.current = setTimeout(() => {
      void onSearch();
    }, 300);
    return () => {
      if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
    };
  }, [externalSearchQuery, hasExternalSearch, onSearch]);

  const onDownload = async (entry: WorkspaceDirEntry) => {
    if (entry.kind !== "file") return;

    // Big single files get the same confirm as folder zips, but at a higher
    // threshold -- the size is already visible in the row, so only interrupt
    // when the pull is genuinely heavy. Size comes from the listing; no RPC.
    const SINGLE_FILE_CONFIRM_BYTES = 50 * 1024 * 1024; // 50 MB
    if ((entry.size ?? 0) > SINGLE_FILE_CONFIRM_BYTES) {
      setDownloadConfirm({
        label: entry.name,
        summary: {
          fileCount: 1,
          dirCount: 0,
          totalBytes: entry.size ?? 0,
          sample: [{ path: entry.path, size: entry.size ?? 0 }],
          truncated: false,
        },
        run: () => { void downloadFileNow(entry); },
      });
      return;
    }
    await downloadFileNow(entry);
  };

  const downloadFileNow = async (entry: WorkspaceDirEntry) => {
    setDownloadingPath(entry.path);
    try {
      const payload = isNamed
        ? await api.downloadNamedWorkspaceFile(namedWorkspaceId!, entry.path)
        : await api.downloadWorkspaceFile(jobId!, entry.path, workspaceSelector);
      const bytes = decodeBase64(payload.contentBase64);
      const blob = new Blob([bytes], { type: payload.mimeType || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = payload.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(friendlyError(err, "Unable to download file."));
    } finally {
      setDownloadingPath(null);
    }
  };

  // ── Big-download guard: summarise the folder server-side first and confirm
  // past these thresholds so one click can't silently pull gigabytes.
  const DOWNLOAD_CONFIRM_BYTES = 1_000_000; // 1 MB
  const DOWNLOAD_CONFIRM_FILES = 100;
  const [downloadConfirm, setDownloadConfirm] = useState<{
    label: string;
    summary: WorkspaceDirSummary;
    run: () => void;
  } | null>(null);

  const guardDirDownload = async (path: string, label: string, run: () => void) => {
    if (!isNamed || !namedWorkspaceId) { run(); return; }
    try {
      const summary = await api.summarizeNamedWorkspaceDir(namedWorkspaceId, path || undefined);
      if (summary.truncated || summary.fileCount > DOWNLOAD_CONFIRM_FILES || summary.totalBytes > DOWNLOAD_CONFIRM_BYTES) {
        setDownloadConfirm({ label, summary, run });
        return;
      }
    } catch {
      // Summary is best-effort -- never block a download on it.
    }
    run();
  };

  const onDownloadDir = async (entry: WorkspaceDirEntry) => {
    if (entry.kind !== "directory") return;
    if (!isNamed) return; // only supported in named workspace mode for now

    const n = typeof entry.childCount === "number" ? entry.childCount : undefined;
    const progress = toast.loading(
      n !== undefined
        ? `Preparing zip file… (${n} item${n === 1 ? "" : "s"})`
        : "Preparing zip file…",
    );
    setDownloadingDirPath(entry.path);
    try {
      const payload = await api.downloadNamedWorkspaceDir(namedWorkspaceId!, entry.path);
      const bytes = decodeBase64(payload.contentBase64);
      const blob = new Blob([bytes], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = payload.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success(`Downloaded ${payload.fileName}`, { id: progress });
    } catch (err) {
      toast.error(friendlyError(err, "Unable to zip directory."), { id: progress });
    } finally {
      setDownloadingDirPath(null);
    }
  };

  const uploadFiles = async (items: File[] | DroppedFile[]) => {
    if (items.length === 0) return;
    if (!isNamed && (!workspace || workspace.provider !== "local")) return;

    // Normalise: plain File[] (from input) → DroppedFile[]
    const entries: DroppedFile[] = items[0] instanceof File
      ? (items as File[]).map((f) => ({ file: f, relativePath: f.name }))
      : (items as DroppedFile[]);

    setUploading(true);
    const failed: string[] = [];
    let succeeded = 0;
    try {
      for (const { file, relativePath } of entries) {
        try {
          const base64 = await fileToBase64(file);
          const target = toWorkspacePath(currentPath, relativePath);
          if (isNamed) {
            await api.uploadNamedWorkspaceFile(namedWorkspaceId!, target, base64, true);
          } else {
            await api.uploadWorkspaceFile(jobId!, target, base64, true, workspaceSelector);
          }
          succeeded++;
        } catch {
          failed.push(relativePath);
        }
      }
      if (succeeded > 0) await loadDirectory();
      if (failed.length > 0) {
        const msg = failed.length === entries.length
          ? `Failed to upload ${failed.length === 1 ? failed[0] : `all ${failed.length} files`}.`
          : `Uploaded ${succeeded} file${succeeded !== 1 ? "s" : ""}. Failed: ${failed.join(", ")}`;
        toast.error(msg);
      }
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const onOpenEntry = (entry: WorkspaceDirEntry) => {
    if (entry.kind === "directory") {
      setCurrentPath(entry.path);
      return;
    }
    openPreviewEntry(entry);
  };

  const startCreateFolder = () => {
    setCreatingFolder(true);
    setNewFolderName("");
    setTimeout(() => newFolderInputRef.current?.focus(), 50);
  };

  const commitCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) { setCreatingFolder(false); return; }
    if (name.includes("/") || name.includes("\\")) { toast.error("Folder name cannot contain slashes."); return; }
    const folderPath = currentPath ? `${currentPath}/${name}` : name;
    try {
      if (isNamed && namedWorkspaceId) {
        await api.mkdirNamedWorkspace(namedWorkspaceId, folderPath);
      }
      setCreatingFolder(false);
      setNewFolderName("");
      // Server emits workspace.files.updated → syncRevision reload handles it
    } catch (err) {
      toast.error(friendlyError(err, "Failed to create folder."));
    }
  };

  const onDeleteEntry = async (entry: WorkspaceDirEntry): Promise<boolean> => {
    const label = entry.kind === "directory" ? `folder "${entry.name}" and all its contents` : `"${entry.name}"`;
    if (!window.confirm(`Delete ${label}?`)) return false;
    try {
      if (isNamed && namedWorkspaceId) {
        await api.deleteNamedWorkspacePath(namedWorkspaceId, entry.path);
      }
      // Server emits workspace.files.updated → syncRevision reload handles it
      return true;
    } catch (err) {
      toast.error(friendlyError(err, "Failed to delete."));
      return false;
    }
  };

  const onRenameEntry = async (entry: WorkspaceDirEntry, newName: string): Promise<boolean> => {
    try {
      if (isNamed && namedWorkspaceId) {
        await api.renameNamedWorkspacePath(namedWorkspaceId, entry.path, newName);
      }
      // Don't call loadDirectory() here -- the server emits workspace.files.updated
      // which triggers a reload via syncRevision. Calling it explicitly would cause
      // a double-reload and visible screen flash.
      return true;
    } catch (err) {
      toast.error(friendlyError(err, "Failed to rename."));
      return false;
    }
  };

  // Rename from the fullscreen preview: rows rename inline, but the preview
  // has no row to edit, so a prompt carries the same operation. On success the
  // open preview must follow the file to its new path or the next reload 404s.
  const renamePreviewEntry = async (entry: WorkspaceDirEntry) => {
    const next = window.prompt("Rename file", entry.name)?.trim();
    if (!next || next === entry.name) return;
    if (next.includes("/") || next.includes("\\")) {
      toast.error("Name cannot contain slashes.");
      return;
    }
    if (await onRenameEntry(entry, next)) {
      const dir = parentPath(entry.path);
      setPreviewEntry({ ...entry, name: next, path: dir ? `${dir}/${next}` : next });
    }
  };

  // The fullscreen preview's ⋮ menu mirrors the file row's menu -- same
  // actions, same gating (WorkspaceEntry builds the row copy of this list).
  const buildPreviewActions = (entry: WorkspaceDirEntry | null): RowAction[] => {
    if (!entry || entry.kind !== "file") return [];
    const entryProtected = isPathProtected(protectedPaths, protectedExact, entry.path);
    const actions: RowAction[] = [
      {
        key: "download",
        label: downloadingPath === entry.path ? "Downloading..." : "Download",
        icon: Download,
        disabled: downloadingPath === entry.path,
        onSelect: () => { void onDownload(entry); },
      },
    ];
    const editGroupStart = actions.length;
    if (isNamed && !entryProtected) {
      actions.push({ key: "rename", label: "Rename", icon: Pencil, onSelect: () => { void renamePreviewEntry(entry); } });
      actions.push({ key: "cut", label: "Cut", icon: Scissors, onSelect: () => onCutSingle(entry) });
    }
    if (isNamed) {
      actions.push({ key: "copy", label: "Copy", icon: Copy, onSelect: () => onCopySingle(entry) });
    }
    if (actions.length > editGroupStart) {
      actions[editGroupStart].separatorBefore = true;
    }
    if (isNamed && !entryProtected) {
      actions.push({
        key: "delete",
        label: "Delete",
        icon: Trash2,
        destructive: true,
        onSelect: () => {
          void onDeleteEntry(entry).then((deleted) => {
            if (!deleted) return;
            // Keep browsing: hop to the nearest sibling file (next, else
            // previous); close only when the deleted file was the last one.
            // Open file lists refresh via the workspace.files.updated event.
            const files = sortedEntries.filter((e) => e.kind === "file");
            const idx = files.findIndex((e) => e.path === entry.path);
            const nearest = idx === -1 ? undefined : files[idx + 1] ?? files[idx - 1];
            if (nearest) openPreviewEntry(nearest);
            else closePreviewModal();
          });
        },
      });
    }
    return actions;
  };

  const onPaste = async () => {
    if (!hasClipboard || !isNamed || !namedWorkspaceId) return;
    const failed: string[] = [];
    for (const entry of clipboardEntries) {
      // copy/crossMove take the destination DIRECTORY -- the server joins
      // basename(src) itself; passing dir/name here nests the entry inside a
      // directory named after itself.
      try {
        if (isSameWorkspacePaste && clipboardMode === "cut") {
          // Same workspace cut → simple move
          await api.moveNamedWorkspacePath(namedWorkspaceId, entry.path, currentPath);
        } else if (clipboardMode === "cut") {
          // Cross-workspace cut → crossMove
          await api.crossMoveWorkspacePath(clipboardWorkspaceId!, entry.path, namedWorkspaceId, currentPath);
        } else {
          // Copy (same or cross-workspace)
          await api.copyWorkspacePath(clipboardWorkspaceId!, entry.path, namedWorkspaceId, currentPath);
        }
      } catch {
        failed.push(entry.name);
      }
    }
    if (failed.length > 0) {
      toast.error(`Failed to ${clipboardMode === "cut" ? "move" : "copy"}: ${failed.join(", ")}`);
    }
    clearClipboard();
    setSelectedPaths(new Set());
    // Server emits workspace.files.updated → syncRevision reload handles it
  };

  const onCutSelected = () => {
    if (!namedWorkspaceId) return;
    const toCut = entries.filter((e) => selectedPaths.has(e.path));
    if (toCut.length === 0) return;
    setClipboard({ entries: toCut, sourceWorkspaceId: namedWorkspaceId, mode: "cut" });
  };

  const onCopySelected = () => {
    if (!namedWorkspaceId) return;
    const toCopy = entries.filter((e) => selectedPaths.has(e.path));
    if (toCopy.length === 0) return;
    setClipboard({ entries: toCopy, sourceWorkspaceId: namedWorkspaceId, mode: "copy" });
    toast.success(`Copied ${toCopy.length} item${toCopy.length !== 1 ? "s" : ""}`);
  };

  const onCutSingle = (entry: WorkspaceDirEntry) => {
    if (!namedWorkspaceId) return;
    // If entry is already in selection, cut all selected; otherwise cut just this one
    if (selectedPaths.has(entry.path) && selectedPaths.size > 1) {
      const toCut = entries.filter((e) => selectedPaths.has(e.path));
      setClipboard({ entries: toCut, sourceWorkspaceId: namedWorkspaceId, mode: "cut" });
    } else {
      setClipboard({ entries: [entry], sourceWorkspaceId: namedWorkspaceId, mode: "cut" });
      setSelectedPaths(new Set([entry.path]));
    }
  };

  const onCopySingle = (entry: WorkspaceDirEntry) => {
    if (!namedWorkspaceId) return;
    if (selectedPaths.has(entry.path) && selectedPaths.size > 1) {
      const toCopy = entries.filter((e) => selectedPaths.has(e.path));
      setClipboard({ entries: toCopy, sourceWorkspaceId: namedWorkspaceId, mode: "copy" });
      toast.success(`Copied ${toCopy.length} items`);
    } else {
      setClipboard({ entries: [entry], sourceWorkspaceId: namedWorkspaceId, mode: "copy" });
      toast.success(`Copied "${entry.name}"`);
    }
  };

  // ── Drag & drop between rows: drag entries onto a folder row, then confirm
  // move vs copy in a modal. Reuses the same RPCs as clipboard cut/copy/paste.
  const dragSourcesRef = useRef<WorkspaceDirEntry[] | null>(null);
  const [pendingDrop, setPendingDrop] = useState<{ sources: WorkspaceDirEntry[]; target: WorkspaceDirEntry } | null>(null);
  const [dropAction, setDropAction] = useState<"move" | "copy" | null>(null);

  const handleDragStartEntry = (entry: WorkspaceDirEntry, e: React.DragEvent) => {
    // Dragging a selected row drags the whole selection, like cut/copy.
    const sources = selectedPaths.has(entry.path) && selectedPaths.size > 1
      ? entries.filter((en) => selectedPaths.has(en.path))
      : [entry];
    dragSourcesRef.current = sources;
    e.dataTransfer.effectAllowed = "copyMove";
    e.dataTransfer.setData("application/x-easy-workspace-entry", "1");
    e.dataTransfer.setData("text/plain", sources.map((s) => s.name).join(", "));
  };

  const handleDropOnEntry = (target: WorkspaceDirEntry) => {
    const sources = dragSourcesRef.current;
    dragSourcesRef.current = null;
    if (!sources || sources.length === 0 || target.kind !== "directory") return;
    const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    const valid = sources.filter(
      (s) =>
        s.path !== target.path &&
        !target.path.startsWith(`${s.path}/`) && // not into its own subtree
        parentOf(s.path) !== target.path, // not already there
    );
    if (valid.length === 0) return;
    setPendingDrop({ sources: valid, target });
  };

  const performDrop = async (mode: "move" | "copy") => {
    if (!pendingDrop || !isNamed || !namedWorkspaceId) return;
    setDropAction(mode);
    const failed: string[] = [];
    for (const source of pendingDrop.sources) {
      try {
        if (mode === "move") {
          if (isPathProtected(protectedPaths, protectedExact, source.path)) {
            failed.push(`${source.name} (protected)`);
            continue;
          }
          await api.moveNamedWorkspacePath(namedWorkspaceId, source.path, pendingDrop.target.path);
        } else {
          // Destination DIRECTORY only -- the server joins basename(src).
          await api.copyWorkspacePath(namedWorkspaceId, source.path, namedWorkspaceId, pendingDrop.target.path);
        }
      } catch {
        failed.push(source.name);
      }
    }
    if (failed.length > 0) {
      toast.error(`Failed to ${mode}: ${failed.join(", ")}`);
    }
    setDropAction(null);
    setPendingDrop(null);
    if (mode === "move") setSelectedPaths(new Set());
    // Server emits workspace.files.updated → syncRevision reload handles it
  };

  const onDeleteSelected = async () => {
    if (!isNamed || !namedWorkspaceId) return;
    const paths = [...selectedPaths];
    if (paths.length === 0) return;
    setDeleting(true);
    const failed: string[] = [];
    for (const p of paths) {
      try {
        await api.deleteNamedWorkspacePath(namedWorkspaceId, p);
      } catch {
        const name = p.split("/").pop() || p;
        failed.push(name);
      }
    }
    if (failed.length > 0) {
      toast.error(`Failed to delete: ${failed.join(", ")}`);
    }
    setSelectedPaths(new Set());
    setConfirmingDelete(false);
    setDeleting(false);
    // Server emits workspace.files.updated for each delete → syncRevision reload handles it
  };

  const onToggleSelect = (entry: WorkspaceDirEntry, shiftKey: boolean) => {
    const clickedIndex = sortedEntries.findIndex((e) => e.path === entry.path);
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastSelectedIndexRef.current >= 0) {
        const from = Math.min(lastSelectedIndexRef.current, clickedIndex);
        const to = Math.max(lastSelectedIndexRef.current, clickedIndex);
        // Invert: if the clicked item is already selected, deselect the range; otherwise select it
        const selecting = !prev.has(entry.path);
        for (let i = from; i <= to; i++) {
          if (selecting) next.add(sortedEntries[i].path);
          else next.delete(sortedEntries[i].path);
        }
        // Don't update anchor on shift-click -- anchor stays at last non-shift click
      } else {
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        lastSelectedIndexRef.current = clickedIndex;
      }
      return next;
    });
  };

  const downloadCurrentDirAsZip = async () => {
    if (!isNamed || !namedWorkspaceId) return;
    // Per Zendesk #275: the action was reported as a silent no-op on a
    // live customer instance. Adding explicit progress feedback +
    // payload-shape validation + console.error so:
    //   - the operator sees something happening (toast.loading)
    //   - if the plugin returns an empty/truncated payload (the most
    //     likely silent-failure mode — JSON-RPC frame size cap on a
    //     large zip), we surface a real error instead of saving a 0-byte
    //     file the user thinks "didn't work"
    //   - support has enough breadcrumbs in the JS console to triage
    const progressToast = toast.loading("Preparing zip file…");
    try {
      const payload = await api.downloadNamedWorkspaceDir(namedWorkspaceId, currentPath || undefined);
      if (!payload || typeof payload.contentBase64 !== "string" || payload.contentBase64.length === 0) {
        throw new Error("The runtime returned an empty archive. The folder may be too large to zip in one response.");
      }
      const bytes = decodeBase64(payload.contentBase64);
      if (bytes.byteLength === 0) {
        throw new Error("The decoded archive is empty — nothing was downloaded.");
      }
      const blob = new Blob([bytes], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = payload.fileName || "workspace.zip";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success(`Downloaded ${payload.fileName ?? "workspace.zip"}`, { id: progressToast });
    } catch (err) {
      // Log into the JS console too so support can grab a stack from a
      // remote user's DevTools, not just the toast string.
      console.error("[Files] downloadCurrentDirAsZip failed", err);
      toast.error(friendlyError(err, "Unable to zip directory."), { id: progressToast });
    }
  };

  // Imperative handle for parent to trigger toolbar actions
  // If path looks like a file (has extension), navigate to parent dir and
  // queue the file open; otherwise just navigate. Used by the imperative
  // handle (deep links) and by search-result clicks.
  const navigateToPath = (path: string, opts?: { line?: number; lineEnd?: number; directory?: boolean }) => {
    const line = opts?.line != null ? { start: opts.line, end: opts.lineEnd } : null;
    const lastSlash = path.lastIndexOf("/");
    const name = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
    if (!opts?.directory && name.includes(".")) {
      const dir = lastSlash >= 0 ? path.slice(0, lastSlash) : "";
      pendingFileOpenRef.current = name;
      pendingOpenLineRef.current = line;
      if (dir === currentPath) {
        // Already in the target directory -- try to open immediately from loaded entries
        const match = entries.find((e) => e.kind === "file" && e.name === name);
        if (match) {
          pendingFileOpenRef.current = null;
          pendingOpenLineRef.current = null;
          openPreviewEntry(match, line);
          return;
        }
        // If the explorer is already open, currentPath may be unchanged while
        // the workspace context has changed or the directory listing is stale.
        // Reload so the pending file-open can resolve against fresh entries.
        void loadDirectory();
        return;
      }
      setCurrentPath(dir);
    } else {
      pendingFileOpenRef.current = null;
      pendingOpenLineRef.current = null;
      setCurrentPath(path);
    }
  };

  useImperativeHandle(ref, () => ({
    triggerUpload: () => fileInputRef.current?.click(),
    triggerCreateFolder: () => startCreateFolder(),
    downloadCurrentDirAsZip: () => {
      const label = currentPath ? (currentPath.split("/").pop() ?? currentPath) : (workspaceName ?? "workspace");
      void guardDirDownload(currentPath, label, () => { void downloadCurrentDirAsZip(); });
    },
    navigateTo: navigateToPath,
    fileNeighbours: (path: string) => {
      const files = sortedEntries.filter((e) => e.kind === "file");
      const index = files.findIndex((f) => f.path === path);
      return {
        prev: index > 0 ? files[index - 1] : null,
        next: index >= 0 && index < files.length - 1 ? files[index + 1] : null,
        index,
        count: files.length,
      };
    },
  }));

  return (
    <div className={cn("flex flex-col overflow-hidden", compact ? "gap-0" : "gap-4", className)}>
      {!hideToolbar && (
        <WorkspaceToolbar
          compact={compact}
          onUploadClick={compact ? undefined : () => fileInputRef.current?.click()}
          onCreateFolder={compact || !isNamed ? undefined : startCreateFolder}
        />
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length) void uploadFiles(files);
          event.target.value = "";
        }}
      />

      {/* While search results overlay the list, lock the outer scroll -- the
          overlay is anchored to the content box, so container scroll would
          drag it out of view (results have their own inner scroll area). */}
      <div ref={listContainerRef} className={cn("relative border border-border bg-card flex-1 min-h-0", effectiveQuery.trim() ? "overflow-hidden" : "overflow-y-auto", compact ? "rounded-none border-x-0 border-t-0" : "rounded-lg")}>
        {/* Search results overlay */}
        {effectiveQuery.trim() && (
          <div className="absolute inset-0 z-10 flex flex-col bg-card overflow-hidden">
            <div className="flex items-center gap-2 px-3 py-2 border-b border-border text-xs text-muted-foreground flex-shrink-0">
              {searching
                ? <><Loader2 className="h-3.5 w-3.5 animate-spin" />Searching...</>
                : (() => {
                    const fileCount = new Set(searchHits.map((h) => h.path)).size;
                    return <>{fileCount} file{fileCount !== 1 ? "s" : ""} match “{effectiveQuery.trim()}”</>;
                  })()
              }
              <button
                type="button"
                className="ml-auto text-xs hover:text-foreground transition-colors cursor-pointer"
                onClick={() => { setSearchHits([]); if (hasExternalSearch) onSearchClear?.(); else setInternalQuery(""); }}
              >
                Clear
              </button>
            </div>
            <div className="overflow-auto flex-1">
              {!searching && searchHits.length === 0 && (
                <div className="px-3 py-4 text-sm text-muted-foreground text-center">
                  No files match “{effectiveQuery.trim()}” under /{currentPath || ""}.
                </div>
              )}
              {(() => {
                // The server walks the tree and interleaves name and content
                // hits in traversal order, with the same file able to appear
                // in both. Group + dedupe so the reader can tell WHY each
                // file matched: by its name, or by text inside it.
                const byPath = (a: WorkspaceSearchHit, b: WorkspaceSearchHit) => a.path.localeCompare(b.path);
                const snippetByPath = new Map(
                  searchHits.filter((h) => h.match === "content" && h.snippet).map((h) => [h.path, h.snippet!]),
                );
                const nameHits = searchHits.filter((h) => h.match === "name").sort(byPath);
                const namePaths = new Set(nameHits.map((h) => h.path));
                const contentHits = searchHits
                  .filter((h) => h.match === "content" && !namePaths.has(h.path))
                  .sort(byPath);

                const query = effectiveQuery.trim();
                const highlight = (text: string) => {
                  const idx = text.toLowerCase().indexOf(query.toLowerCase());
                  if (idx < 0 || !query) return <>{text}</>;
                  return (
                    <>
                      {text.slice(0, idx)}
                      <span className="rounded-sm bg-brand-icon/20 text-foreground font-medium">
                        {text.slice(idx, idx + query.length)}
                      </span>
                      {text.slice(idx + query.length)}
                    </>
                  );
                };

                const renderHit = (hit: WorkspaceSearchHit, snippet?: string) => {
                  const lastSlash = hit.path.lastIndexOf("/");
                  const name = lastSlash >= 0 ? hit.path.slice(lastSlash + 1) : hit.path;
                  const dir = lastSlash >= 0 ? hit.path.slice(0, lastSlash) : "";
                  const Glyph = fileKindIcon(name);
                  return (
                    <button
                      key={hit.path}
                      type="button"
                      onClick={() => {
                        setSearchHits([]);
                        if (hasExternalSearch) onSearchClear?.(); else setInternalQuery("");
                        navigateToPath(hit.path);
                      }}
                      className="group w-full flex items-start gap-2 px-3 py-2 border-b border-border last:border-b-0 hover:bg-accent transition-colors text-left"
                    >
                      <Glyph className="h-4 w-4 shrink-0 text-brand-icon mt-0.5" />
                      <div className="flex-1 min-w-0">
                        {/* min-w-0 on the spans themselves, not just the row: a
                            flex item defaults to min-width:auto, so `truncate`
                            alone cannot shrink one below its text. The row grew
                            past the panel instead, and the scroller cut the
                            line mid-word with no ellipsis to show it had. The
                            path takes the slack, so the filename goes last. */}
                        <div className="flex items-baseline gap-2 min-w-0">
                          <span className="min-w-0 truncate text-sm font-semibold text-foreground">{highlight(name)}</span>
                          {dir && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">/{dir}</span>}
                        </div>
                        {snippet && (
                          <div className="truncate text-xs text-muted-foreground mt-0.5">{highlight(snippet)}</div>
                        )}
                      </div>
                    </button>
                  );
                };

                const sectionHeader = (label: string, count: number) => (
                  <div className="px-3 py-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground bg-muted/40 border-b border-border">
                    {label} ({count})
                  </div>
                );

                return (
                  <>
                    {nameHits.length > 0 && (
                      <>
                        {sectionHeader("Matching file names", nameHits.length)}
                        {nameHits.map((hit) => renderHit(hit, snippetByPath.get(hit.path)))}
                      </>
                    )}
                    {contentHits.length > 0 && (
                      <>
                        {sectionHeader("Found inside files", contentHits.length)}
                        {contentHits.map((hit) => renderHit(hit, hit.snippet))}
                      </>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        )}

        {(() => {
          const allSelected = entries.length > 0 && entries.every((e) => selectedPaths.has(e.path));
          const someSelected = selectedPaths.size > 0 && !allSelected;
          const toggleAll = () => {
            if (allSelected) {
              setSelectedPaths(new Set());
              lastSelectedIndexRef.current = -1;
            } else {
              setSelectedPaths(new Set(entries.map((e) => e.path)));
              lastSelectedIndexRef.current = entries.length - 1;
            }
          };
          const selectAllBtn = isNamed && entries.length > 0 && (
            <button
              type="button"
              onClick={toggleAll}
              aria-label={allSelected ? "Deselect all" : "Select all"}
              className="shrink-0 flex items-center justify-center self-stretch -ml-3 pl-3 pr-1 cursor-pointer"
            >
              <span className={`flex items-center justify-center w-4 h-4 rounded border transition-colors ${
                allSelected
                  ? "bg-primary border-primary text-primary-foreground"
                  : someSelected
                    ? "bg-primary/30 border-primary"
                    : "border-foreground/40 bg-background hover:border-primary"
              }`}>
                {allSelected && <Check className="h-3 w-3" />}
                {someSelected && <span className="block w-2 h-0.5 bg-primary rounded-full" />}
              </span>
            </button>
          );

          if (isNamed && hasClipboard) return (
            <div className="h-11 px-3 border-b border-border shadow-sm text-xs text-muted-foreground flex items-center gap-2 shrink-0 sticky top-0 z-10 bg-background">
              {selectAllBtn}
              {clipboardMode === "copy" ? <Copy className="h-3.5 w-3.5 shrink-0" /> : <Scissors className="h-3.5 w-3.5 shrink-0" />}
              <span className="flex-1 truncate min-w-0">
                {clipboardEntries.length === 1
                  ? <>{clipboardMode === "copy" ? "Copied" : "Cut"}: <span className="font-mono text-foreground">{clipboardEntries[0].name}</span>{!isSameWorkspacePaste && <span className="text-muted-foreground/60"> (other workspace)</span>}</>
                  : <>{clipboardEntries.length} items {clipboardMode === "copy" ? "copied" : "cut"}{!isSameWorkspacePaste && <span className="text-muted-foreground/60"> (other workspace)</span>}</>
                }
              </span>
              <button type="button" className="shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={() => void onPaste()}>
                Paste here
              </button>
              <span className="text-border select-none shrink-0">|</span>
              <button type="button" className="shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={() => { clearClipboard(); setSelectedPaths(new Set()); }}>
                Cancel
              </button>
            </div>
          );

          if (isNamed && selectedPaths.size > 0) return (
            <div className="h-11 px-3 border-b border-border shadow-sm text-xs text-muted-foreground flex items-center gap-2 shrink-0 sticky top-0 z-10 bg-background">
              {selectAllBtn}
              <span className="flex-1">{selectedPaths.size} item{selectedPaths.size !== 1 ? "s" : ""} selected</span>
              <button type="button" className="flex items-center gap-1 shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={onCutSelected}>
                <Scissors className="h-3 w-3" />
                Cut
              </button>
              <span className="text-border select-none shrink-0">|</span>
              <button type="button" className="flex items-center gap-1 shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={onCopySelected}>
                <Copy className="h-3 w-3" />
                Copy
              </button>
              <span className="text-border select-none shrink-0">|</span>
              <button type="button" className="shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={() => setSelectedPaths(new Set())}>
                Clear
              </button>
              <span className="text-border select-none shrink-0">|</span>
              {confirmingDelete ? (
                <>
                  <button
                    type="button"
                    className="flex items-center gap-1 shrink-0 text-destructive hover:text-destructive/80 transition-colors cursor-pointer font-medium"
                    onClick={() => void onDeleteSelected()}
                    disabled={deleting}
                  >
                    <Trash2 className="h-3 w-3" />
                    {deleting ? "Deleting…" : "Confirm"}
                  </button>
                  <button type="button" className="shrink-0 hover:text-foreground transition-colors cursor-pointer" onClick={() => setConfirmingDelete(false)}>
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="flex items-center gap-1 shrink-0 text-destructive/70 hover:text-destructive transition-colors cursor-pointer"
                  onClick={() => setConfirmingDelete(true)}
                >
                  <Trash2 className="h-3 w-3" />
                  Delete
                </button>
              )}
            </div>
          );

          return (() => {
            const segments = currentPath.split("/").filter(Boolean);
            return (
              <div className="h-11 px-3 border-b border-border shadow-sm text-xs font-mono text-muted-foreground flex items-center gap-2 overflow-hidden shrink-0 sticky top-0 z-10 bg-background">
                {selectAllBtn}
                <button type="button" onClick={() => setCurrentPath("")} title={workspaceName || "Root"}>
                  <HardDrive className="h-4 w-4 shrink-0 text-muted-foreground hover:text-foreground transition-colors cursor-pointer" />
                </button>
                <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-hidden">
                  {segments.length === 0 ? (
                    <button
                      type="button"
                      onClick={() => setCurrentPath("")}
                      className="hover:text-foreground hover:underline cursor-pointer transition-colors truncate"
                    >
                      {workspaceName || "/"}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => setCurrentPath("")}
                        className="hover:text-foreground hover:underline cursor-pointer transition-colors shrink-0"
                        title={workspaceName || "/"}
                      >
                        /
                      </button>
                      {/* Mobile: collapse middle segments to ellipsis */}
                      {segments.length > 1 && (
                        <span className="contents md:hidden">
                          <button
                            type="button"
                            onClick={() => setCurrentPath(segments.slice(0, -1).join("/"))}
                            className="hover:text-foreground hover:underline cursor-pointer transition-colors shrink-0"
                            title={segments.slice(0, -1).join("/")}
                          >
                            &hellip;
                          </button>
                          <span className="select-none shrink-0">/</span>
                        </span>
                      )}
                      {/* Desktop: show all intermediate segments */}
                      {segments.slice(0, -1).map((seg, i) => (
                        <span key={seg + i} className="hidden md:contents">
                          <button
                            type="button"
                            onClick={() => setCurrentPath(segments.slice(0, i + 1).join("/"))}
                            className="hover:text-foreground hover:underline cursor-pointer transition-colors shrink-0"
                          >
                            {seg}
                          </button>
                          <span className="select-none shrink-0">/</span>
                        </span>
                      ))}
                      <span className="text-foreground font-medium truncate">{segments[segments.length - 1]}</span>
                    </>
                  )}
                </div>
                {headerActions}
              </div>
            );
          })()
        })()}

        {error && (
          <MissingFileOr error={error} noun="workspace">
            <div className="p-4 text-sm text-destructive">{error}</div>
          </MissingFileOr>
        )}

        {!error && (
          <WorkspaceDropZone
            enabled={isNamed || workspace?.provider === "local"}
            onFiles={(files) => {
              void uploadFiles(files);
            }}
            className=""
          >
            {(currentPath || (!compact && entries.length > 0)) && (
              <div className="h-11 flex items-center gap-2 px-3 border-b border-border">
                {/* Combined checkbox+icon column (w-11 = w-5 checkbox + gap-2 + w-4 icon) */}
                {currentPath ? (
                  <button
                    type="button"
                    onClick={() => setCurrentPath(parentPath(currentPath))}
                    className="w-11 shrink-0 inline-flex items-center justify-center gap-1 cursor-pointer text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <FolderUp className="h-4 w-4" />
                    <span className="text-sm text-foreground">..</span>
                  </button>
                ) : (
                  <span className="w-11 shrink-0" />
                )}
                {/* Name column */}
                <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
                  {!compact && (
                    <button
                      type="button"
                      onClick={() => toggleSort("name")}
                      className={`inline-flex items-center gap-0.5 text-xs transition-colors cursor-pointer ${
                        sortKey === "name" ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <span>Name</span>
                      {sortKey === "name" && sortDir === "asc" ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                    </button>
                  )}
                </div>
                {!compact && (
                  <button
                    type="button"
                    onClick={() => toggleSort("size")}
                    className={`hidden w-20 md:inline-flex items-center justify-end gap-0.5 text-xs transition-colors cursor-pointer flex-shrink-0 ${
                      sortKey === "size" ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span>Items</span>
                    {sortKey === "size" && sortDir === "asc" ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                )}
                {!compact && (
                  <button
                    type="button"
                    onClick={() => toggleSort("date")}
                    className={`hidden w-28 md:inline-flex items-center justify-end gap-0.5 text-xs transition-colors cursor-pointer flex-shrink-0 ${
                      sortKey === "date" ? "text-foreground" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <span>Date</span>
                    {sortKey === "date" && sortDir === "asc" ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  </button>
                )}
                <span className="w-8 flex-shrink-0" />
              </div>
            )}
            {creatingFolder && (
              <div className="h-11 flex items-center gap-2 px-3 border-b border-border bg-accent/30">
                {isNamed && <span className="w-5 shrink-0" />}
                <FolderPlus className="h-4 w-4 shrink-0 text-warning" />
                <input
                  ref={newFolderInputRef}
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="Folder name"
                  className="flex-1 min-w-0 bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); void commitCreateFolder(); }
                    if (e.key === "Escape") { setCreatingFolder(false); }
                  }}
                  onBlur={() => { void commitCreateFolder(); }}
                />
                {/* Spacers to match WorkspaceEntry column widths: size + date + menu */}
                {!compact && <span className="hidden w-20 md:inline flex-shrink-0" />}
                <span className={cn("hidden md:inline flex-shrink-0", compact ? "w-16" : "w-28")} />
                <span className="w-8 flex-shrink-0" />
              </div>
            )}
            {loading && entries.length === 0 && [35, 50, 28, 42, 30, 45].map((w, i) => (
              <div key={i} className="h-11 flex items-center gap-2 px-3 border-b border-border">
                {isNamed && <span className="w-5 shrink-0" />}
                <Skeleton className="h-4 w-4 shrink-0 rounded" />
                <Skeleton className="h-3.5 rounded" style={{ width: `${w}%` }} />
                <span className="flex-1" />
                {!compact && <Skeleton className="hidden md:block h-3 w-12 flex-shrink-0 rounded" />}
                <Skeleton className={cn("hidden md:block h-3 flex-shrink-0 rounded", compact ? "w-12" : "w-20")} />
                <span className="w-8 flex-shrink-0" />
              </div>
            ))}
            {!loading && entries.length === 0 && (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex flex-col items-center justify-center gap-2 w-full py-10 text-muted-foreground hover:text-foreground hover:bg-accent/50 transition-colors cursor-pointer"
              >
                <Upload className="h-8 w-8 stroke-1" />
                <span className="text-sm">Drop files here to upload</span>
              </button>
            )}
            {sortedEntries.map((entry) => {
              const entryProtected = isPathProtected(protectedPaths, protectedExact, entry.path);
              // Attaching is impossible (server rejects nested shares) when the
              // folder sits INSIDE an existing share or CONTAINS one -- hide the
              // menu item entirely. A folder that IS a mount keeps its item
              // ("Edit cloud sync").
              const attachBlocked =
                entry.kind === "directory" &&
                !mountByPath.has(entry.path) &&
                (mounts ?? []).some((m) => {
                  const rel = mountPathRelation(entry.path, m.localSubPath);
                  return rel === "inside" || rel === "contains";
                });
              return (
              <WorkspaceEntry
                key={entry.path}
                entry={entry}
                compact={compact}
                downloading={downloadingPath === entry.path}
                downloadingDir={downloadingDirPath === entry.path}
                hasCloudMount={entry.kind === "directory" && mountByPath.has(entry.path)}
                onOpen={onOpenEntry}
                onDownload={(item) => { void onDownload(item); }}
                onDownloadDir={isNamed ? (item) => { void guardDirDownload(item.path, item.name, () => { void onDownloadDir(item); }); } : undefined}
                onCloudClick={isNamed && remotes && !attachBlocked ? (item) => setCloudEntry(item) : undefined}
                onDelete={isNamed && !entryProtected ? (item) => { void onDeleteEntry(item); } : undefined}
                onRename={isNamed && !entryProtected ? (item, name) => { void onRenameEntry(item, name); } : undefined}
                onCut={isNamed && !entryProtected ? onCutSingle : undefined}
                onCopy={isNamed ? onCopySingle : undefined}
                isCut={isSameWorkspacePaste && clipboardMode === "cut" && clipboardEntries.some((c) => c.path === entry.path)}
                isSelected={selectedPaths.has(entry.path)}
                onToggleSelect={isNamed ? onToggleSelect : undefined}
                anySelected={selectedPaths.size > 0}
                isProtected={entryProtected}
                draggable={isNamed}
                onDragStartEntry={isNamed ? handleDragStartEntry : undefined}
                onDropOnEntry={isNamed ? (item) => handleDropOnEntry(item) : undefined}
              />
              );
            })}
          </WorkspaceDropZone>
        )}
      </div>

      <WorkspaceFileModal
        jobId={isNamed ? undefined : jobId}
        namedWorkspaceId={namedWorkspaceId}
        entry={previewEntry}
        line={previewLine}
        workspaceSelector={isNamed ? undefined : workspaceSelector}
        onClose={closePreviewModal}
        siblingFiles={sortedEntries.filter((e) => e.kind === "file")}
        onNavigate={openPreviewEntry}
        actions={buildPreviewActions(previewEntry)}
      />

      {/* Big-download confirm: totals + largest files before building the zip */}
      <DownloadConfirmModal
        open={downloadConfirm !== null}
        label={downloadConfirm?.label ?? ""}
        summary={downloadConfirm?.summary ?? null}
        onConfirm={() => {
          const run = downloadConfirm?.run;
          setDownloadConfirm(null);
          run?.();
        }}
        onCancel={() => setDownloadConfirm(null)}
      />

      {/* Drop confirm: move or copy the dragged entries into the target folder */}
      <Dialog open={pendingDrop !== null} onOpenChange={(next) => { if (!next && !dropAction) setPendingDrop(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="truncate">
              {pendingDrop?.sources.length === 1
                ? `“${pendingDrop.sources[0].name}”`
                : `${pendingDrop?.sources.length ?? 0} items`}
              {" → "}
              {pendingDrop?.target.name}
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Move or copy into{" "}
            <span className="font-mono text-foreground">/{pendingDrop?.target.path}</span>?
          </p>
          <div className="flex items-center gap-2 pt-1">
            <Button type="button" size="sm" onClick={() => void performDrop("move")} disabled={dropAction !== null}>
              {dropAction === "move" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Scissors className="h-3.5 w-3.5" />}
              Move
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => void performDrop("copy")} disabled={dropAction !== null}>
              {dropAction === "copy" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />}
              Copy
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPendingDrop(null)} disabled={dropAction !== null}>
              Cancel
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {isNamed && namedWorkspaceId && remotes && (
        <CloudFolderModal
          open={cloudEntry !== null}
          workspaceId={namedWorkspaceId}
          localPath={cloudEntry?.path ?? ""}
          remotes={remotes}
          existingMount={cloudEntry ? (mountByPath.get(cloudEntry.path) ?? null) : null}
          onClose={() => setCloudEntry(null)}
          onChanged={() => { setCloudEntry(null); onMountsChanged?.(); }}
        />
      )}
    </div>
  );
});

export default WorkspaceExplorer;
