import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, GripVertical, Loader2, Maximize2, Minimize2, MoreVertical, Pencil, Scissors, Trash2, X, RefreshCw } from "lucide-react";
import mime from "mime";
import { toast } from "sonner";
import FileViewer from "@/components/workspace/FileViewer";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { useClipboard } from "@/contexts/ClipboardContext";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi, type WorkspaceDirEntry } from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useIsMobile } from "@/hooks/use-mobile";
import { isPowerPointMime } from "@/lib/file-mime";
import { usePillPosition, savePillPos } from "./preview-pill-position";
import { useRightPanel, type PreviewMode, type PreviewTarget } from "./RightPanelContext";
import { buildPreviewRefreshUrl, shouldReloadFilePreview } from "./preview-utils";
import { dirnameOf } from "@/components/workspace/resolveMarkdownLink";

// ---------------------------------------------------------------------------
// MIME helpers (same logic as WorkspaceFileModal)
// ---------------------------------------------------------------------------

const CODE_EXT_OVERRIDES: Record<string, string> = {
  js: "application/javascript", mjs: "application/javascript", cjs: "application/javascript",
  jsx: "application/javascript",
  ts: "text/x-typescript", tsx: "text/x-typescript",
  jsonc: "application/json",
  yml: "application/yaml", yaml: "application/yaml",
  py: "text/x-python",
  rs: "text/x-rustsrc", go: "text/x-go", rb: "text/x-ruby",
  cs: "text/x-csharp", kt: "text/x-kotlin", swift: "text/x-swift",
  vue: "text/x-vue", svelte: "text/x-svelte",
  sh: "text/x-shellscript", bash: "text/x-shellscript",
  toml: "text/x-toml", env: "text/x-dotenv",
};

function inferMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase();
  if (ext && CODE_EXT_OVERRIDES[ext]) return CODE_EXT_OVERRIDES[ext];
  return mime.getType(fileName) ?? "application/octet-stream";
}

function isTextMime(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("text/") ||
    m === "application/json" ||
    m === "application/javascript" ||
    m === "application/typescript" ||
    m === "application/xml" ||
    m === "application/x-sh" ||
    m === "application/sql" ||
    m === "application/yaml" ||
    m === "application/x-yaml"
  );
}

function canStreamDirect(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("audio/") ||
    m.startsWith("image/") ||
    m.startsWith("video/") ||
    m === "application/pdf"
  );
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function decodeText(base64: string): string {
  const bytes = decodeBase64ToBytes(base64);
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE)
    return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF)
    return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF)
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface FilePreviewPaneProps {
  target: PreviewTarget;
  mode: PreviewMode;
  onToggleMode: () => void;
  onClose: () => void;
  refreshNonce?: number;
}

const EVENT_DEBOUNCE_MS = 250;

export default function FilePreviewPane({
  target,
  mode,
  onToggleMode,
  onClose,
  refreshNonce = 0,
}: FilePreviewPaneProps) {
  const gateway = useGateway();
  const api = useJobsApi();
  const isMobile = useIsMobile();
  const { openPreview } = useRightPanel();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [mimeType, setMimeType] = useState("application/octet-stream");
  const [signedUrl, setSignedUrl] = useState<string | undefined>(undefined);

  // Revision counter -- bumped by FS change events to trigger reload.
  const [revision, setRevision] = useState(0);
  const revisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bumpRevision = useCallback(() => {
    if (revisionTimerRef.current) clearTimeout(revisionTimerRef.current);
    revisionTimerRef.current = setTimeout(() => {
      revisionTimerRef.current = null;
      setRevision((r) => r + 1);
    }, EVENT_DEBOUNCE_MS);
  }, []);
  const loadIdRef = useRef(0);
  const hasLoadedOnce = useRef(false);
  const seenRefreshNonceRef = useRef(refreshNonce);

  const fileName = useMemo(() => {
    const parts = target.path.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || target.path;
  }, [target.path]);

  const inferredMime = useMemo(() => inferMimeType(fileName), [fileName]);
  const usePowerPointPreview = isPowerPointMime(inferredMime);
  const useDirectStream = canStreamDirect(inferredMime) || usePowerPointPreview;

  // Relative-link resolution for markdown previews. Links and images are
  // authored relative to the file's own directory, but the preview renders
  // inside the SPA route -- so `./other.md` would 404. These resolve such hrefs
  // back to workspace paths: links re-open the preview in place, images stream
  // via a signed URL. See resolveMarkdownLink.ts.
  const baseDir = useMemo(() => dirnameOf(target.path), [target.path]);

  const handleOpenPath = useCallback((path: string) => {
    openPreview({ workspaceId: target.workspaceId, path }, mode);
  }, [openPreview, target.workspaceId, mode]);

  const resolveAssetUrl = useCallback(async (assetPath: string) => {
    const base = gateway.httpBaseUrl;
    if (!base || !gateway.token) throw new Error("Gateway unavailable");
    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", target.workspaceId);
    u.searchParams.set("path", assetPath);
    return gateway.signedUrl(u.toString());
  }, [gateway, target.workspaceId]);

  const mdLinkResolver = useMemo(
    () => ({ baseDir, onOpenPath: handleOpenPath, resolveAssetUrl }),
    [baseDir, handleOpenPath, resolveAssetUrl],
  );

  // Build signed URL for direct-stream types
  useEffect(() => {
    if (!hasLoadedOnce.current) setSignedUrl(undefined);
    if (!useDirectStream) return;
    const base = gateway.httpBaseUrl;
    if (!base || !gateway.token) return;

    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", target.workspaceId);
    u.searchParams.set("path", target.path);
    if (usePowerPointPreview) u.searchParams.set("preview", "pdf");
    u.searchParams.set("__aa_preview_rev", String(revision));

    let cancelled = false;
    gateway.signedUrl(u.toString()).then((signed) => {
      if (!cancelled) {
        setSignedUrl(buildPreviewRefreshUrl(signed, String(revision)));
        setMimeType(usePowerPointPreview ? "application/pdf" : inferredMime);
        hasLoadedOnce.current = true;
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [target.workspaceId, target.path, gateway, useDirectStream, usePowerPointPreview, inferredMime, revision]);

  // Fetch file content for text-based types
  useEffect(() => {
    if (useDirectStream) return;

    const id = ++loadIdRef.current;
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);
    setMimeType(inferredMime);

    api.downloadNamedWorkspaceFile(target.workspaceId, target.path)
      .then((result) => {
        if (loadIdRef.current !== id) return;
        const serverMime = result.mimeType || "application/octet-stream";
        const mime = serverMime === "application/octet-stream" ? inferredMime : serverMime;
        setMimeType(mime);
        if (isTextMime(mime)) {
          setContent(decodeText(result.contentBase64));
        } else {
          setContent(result.contentBase64);
        }
        hasLoadedOnce.current = true;
        setLoading(false);
      })
      .catch((err) => {
        if (loadIdRef.current !== id) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
  }, [target.workspaceId, target.path, api, useDirectStream, inferredMime, revision]);

  // Reset loaded state when target changes
  useEffect(() => { hasLoadedOnce.current = false; }, [target.workspaceId, target.path]);

  useEffect(() => {
    if (refreshNonce === seenRefreshNonceRef.current) return;
    seenRefreshNonceRef.current = refreshNonce;
    setLoading(true);
    setRevision((r) => r + 1);
  }, [refreshNonce]);

  // Live reload: listen for workspace file change events (debounced)
  const handleEvent = useCallback((event: { type: string; workspaceId?: string; payload?: Record<string, unknown> }) => {
    if (event.type !== "workspace.files.updated") return;
    if (event.workspaceId !== target.workspaceId) return;
    if (!shouldReloadFilePreview(event.payload, target.path)) return;
    bumpRevision();
  }, [target.workspaceId, target.path, bumpRevision]);

  useOrchestrationEvents(handleEvent);

  // Manual refresh
  const handleRefresh = useCallback(() => {
    setLoading(true);
    setRevision((r) => r + 1);
  }, []);

  // -------------------------------------------------------------------------
  // File actions (⋮ menu) -- the same set as a workspace-list file row. The
  // pane only knows { workspaceId, path }, so protection is enforced by the
  // server (rejected operations surface as toasts).
  // -------------------------------------------------------------------------

  const { setClipboard } = useClipboard();
  const [downloading, setDownloading] = useState(false);

  const clipboardEntry = useCallback((): WorkspaceDirEntry => ({
    name: fileName,
    path: target.path,
    kind: "file",
    modifiedAt: new Date().toISOString(),
  }), [fileName, target.path]);

  const handleDownload = useCallback(async () => {
    // Direct-stream types (video/audio/image/PDF) can be arbitrarily large --
    // download through the streaming endpoint like the preview itself does
    // (WorkspaceFileModal's header button does the same); the base64 RPC caps
    // at 1GB and buffers the whole file through one JSON-RPC frame.
    if (useDirectStream && signedUrl) {
      const u = new URL(signedUrl);
      // A PowerPoint preview URL serves a converted PDF. Downloads must keep
      // returning the original editable deck.
      u.searchParams.delete("preview");
      u.searchParams.set("download", "1");
      u.searchParams.set("filename", fileName);
      const link = document.createElement("a");
      link.href = u.toString();
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      return;
    }
    setDownloading(true);
    try {
      const result = await api.downloadNamedWorkspaceFile(target.workspaceId, target.path);
      const bytes = decodeBase64ToBytes(result.contentBase64);
      const blob = new Blob([bytes], { type: result.mimeType || "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to download.");
    } finally {
      setDownloading(false);
    }
  }, [api, fileName, target.workspaceId, target.path, useDirectStream, signedUrl]);

  const handleRename = useCallback(async () => {
    const next = window.prompt("Rename file", fileName)?.trim();
    if (!next || next === fileName) return;
    if (next.includes("/") || next.includes("\\")) {
      toast.error("Name cannot contain slashes.");
      return;
    }
    try {
      await api.renameNamedWorkspacePath(target.workspaceId, target.path, next);
      // Follow the file to its new path, or the live-reload effect 404s.
      const dir = dirnameOf(target.path);
      openPreview({ workspaceId: target.workspaceId, path: dir ? `${dir}/${next}` : next }, mode);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to rename.");
    }
  }, [api, fileName, target.workspaceId, target.path, openPreview, mode]);

  const handleDelete = useCallback(async () => {
    if (!window.confirm(`Delete "${fileName}"?`)) return;
    try {
      await api.deleteNamedWorkspacePath(target.workspaceId, target.path);
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete.");
    }
  }, [api, fileName, target.workspaceId, target.path, onClose]);

  // Unlike the explorer, no row picks up cut/copy styling here -- a toast is
  // the only feedback, so both actions get one.
  const handleCut = useCallback(() => {
    setClipboard({ entries: [clipboardEntry()], sourceWorkspaceId: target.workspaceId, mode: "cut" });
    toast.success(`Cut "${fileName}"`);
  }, [setClipboard, clipboardEntry, target.workspaceId, fileName]);

  const handleCopy = useCallback(() => {
    setClipboard({ entries: [clipboardEntry()], sourceWorkspaceId: target.workspaceId, mode: "copy" });
    toast.success(`Copied "${fileName}"`);
  }, [setClipboard, clipboardEntry, target.workspaceId, fileName]);

  const fileActions: RowAction[] = [
    {
      key: "download",
      label: downloading ? "Downloading..." : "Download",
      icon: Download,
      disabled: downloading,
      onSelect: () => { void handleDownload(); },
    },
    { key: "rename", label: "Rename", icon: Pencil, separatorBefore: true, onSelect: () => { void handleRename(); } },
    { key: "cut", label: "Cut", icon: Scissors, onSelect: handleCut },
    { key: "copy", label: "Copy", icon: Copy, onSelect: handleCopy },
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, onSelect: () => { void handleDelete(); } },
  ];


  // Draggable floating controls
  const controlsRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{ startX: number; startY: number; startRight: number; startTop: number } | null>(null);
  const [pillPos, setPillPos] = usePillPosition();

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    // Only drag from the pill background, not the buttons
    if ((e.target as HTMLElement).closest("button")) return;
    e.preventDefault();
    dragState.current = { startX: e.clientX, startY: e.clientY, startRight: pillPos.right, startTop: pillPos.top };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  }, [pillPos.right, pillPos.top]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragState.current || !controlsRef.current) return;
    const parent = controlsRef.current.parentElement;
    if (!parent) return;
    const parentWidth = parent.clientWidth;
    const pillWidth = controlsRef.current.offsetWidth;
    const deltaX = dragState.current.startX - e.clientX;
    const right = Math.max(4, Math.min(parentWidth - pillWidth - 4, dragState.current.startRight + deltaX));
    const top = Math.max(4, dragState.current.startTop + (e.clientY - dragState.current.startY));
    setPillPos({ right, top });
  }, [setPillPos]);

  const onPointerUp = useCallback(() => {
    dragState.current = null;
    // Persist the final position once (not on every pointermove).
    setPillPos((p) => {
      savePillPos(p);
      return p;
    });
  }, [setPillPos]);

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card">
      {/* Floating glass controls. Hidden on mobile -- there the chat/preview
          tab bar carries an inline refresh and the tab itself is the way back,
          so the floating pill is just clutter. */}
      {!isMobile && (
        <div
          ref={controlsRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          className="absolute z-20 flex items-center gap-0.5 rounded-full border border-white/10 bg-gray-900/80 backdrop-blur-md shadow-sm px-1 py-0.5 cursor-grab active:cursor-grabbing select-none"
          style={{ top: pillPos.top, right: pillPos.right }}
        >
          <GripVertical className="h-3.5 w-3.5 text-white/50" />
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
            title="Refresh"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onToggleMode}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
            title={mode === "wide" ? "Standard view" : "Wide view"}
          >
            {mode === "wide" ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
            title="Close preview"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <RowActionsDropdown
            items={fileActions}
            ariaLabel={`Actions for ${fileName}`}
            trigger={
              <button
                type="button"
                className="inline-flex items-center justify-center text-white/70 transition-colors hover:text-white cursor-pointer"
                title="More actions"
              >
                <MoreVertical className="h-5 w-5" />
              </button>
            }
          />

        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-h-0">
        {loading ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center px-6 text-center">
            <p className="text-sm text-destructive">{error}</p>
          </div>
        ) : (
          <FileViewer
            content={content}
            mimeType={mimeType}
            fileName={fileName}
            directUrl={signedUrl}
            className="h-full"
            wideMode={mode === "wide"}
            mdLinkResolver={mdLinkResolver}
          />
        )}
      </div>
    </div>
  );
}
