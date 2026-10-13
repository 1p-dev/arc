import {
  AudioLines,
  Code,
  Copy,
  Download,
  Eye,
  GripVertical,
  Loader2,
  MoreVertical,
  Pencil,
  Scissors,
  Trash2,
  X,
  RefreshCw,
} from "lucide-react";
import mime from "mime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import FileViewer from "@/components/workspace/FileViewer";
import { dirnameOf } from "@/components/workspace/resolveMarkdownLink";
import { useClipboard } from "@/contexts/ClipboardContext";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi, type WorkspaceDirEntry } from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useIsMobile } from "@/hooks/use-mobile";
import { isPowerPointMime } from "@/lib/file-mime";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { PREVIEW_CONTROL_BUTTON, PREVIEW_CONTROLS_SURFACE } from "./preview-controls";
import { usePillPosition, savePillPos } from "./preview-pill-position";
import { buildPreviewRefreshUrl, shouldReloadFilePreview, shouldReloadHtmlFilePreview } from "./preview-utils";
import { FileTabEditor, type FileTabEditorMode } from "./FileTabEditor";
import LineHighlightView from "@/components/workspace/LineHighlightView";
import { MissingFileOr } from "@/components/MissingFileNotice";
import { encodeTextToBase64 } from "@/lib/file-edit";
import { cn } from "@/lib/utils";
import type { PreviewMode, PreviewTarget } from "./RightPanelContext";

// ---------------------------------------------------------------------------
// MIME helpers
// ---------------------------------------------------------------------------

const CODE_EXT_OVERRIDES: Record<string, string> = {
  js: "application/javascript",
  mjs: "application/javascript",
  cjs: "application/javascript",
  jsx: "application/javascript",
  ts: "text/x-typescript",
  tsx: "text/x-typescript",
  jsonc: "application/json",
  yml: "application/yaml",
  yaml: "application/yaml",
  py: "text/x-python",
  rs: "text/x-rustsrc",
  go: "text/x-go",
  rb: "text/x-ruby",
  cs: "text/x-csharp",
  kt: "text/x-kotlin",
  swift: "text/x-swift",
  vue: "text/x-vue",
  svelte: "text/x-svelte",
  sh: "text/x-shellscript",
  bash: "text/x-shellscript",
  toml: "text/x-toml",
  env: "text/x-dotenv",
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
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder("utf-16le").decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff)
    return new TextDecoder("utf-16be").decode(bytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return new TextDecoder("utf-8").decode(bytes.slice(3));
  return new TextDecoder().decode(bytes);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface FilePreviewPaneProps {
  target: PreviewTarget;
  mode: PreviewMode;
  onClose: () => void;
  refreshNonce?: number;
  /** Where a Markdown link to another workspace file goes: a file tab opens it in a tab of its own, a Files tab in place. */
  onOpenPath: (path: string) => void;
  /** The file was renamed: where the pane goes to follow it. A file tab moves to the new path; without it, `onOpenPath`. */
  onRenamed?: (path: string) => void;
  /** The person edited and saved the file in its tab; the tab tells the agent (planning/panels ruling 33). */
  onSaved?: (path: string) => void;
  /** Lines to highlight and scroll to: a search hit, or a line the agent opened the file at. */
  line?: { start: number; end?: number } | null;
}

const EVENT_DEBOUNCE_MS = 250;

export default function FilePreviewPane({
  target,
  mode,
  onClose,
  refreshNonce = 0,
  onOpenPath,
  onRenamed,
  onSaved,
  line = null,
}: FilePreviewPaneProps) {
  // Inside the panels host the controls go on the band (planning/panels B5); elsewhere the pill floats as before.
  const bandSlot = usePanelControlsSlot();
  const inBand = bandSlot !== undefined;
  const gateway = useGateway();
  const api = useJobsApi();
  const isMobile = useIsMobile();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState("");
  // Editing in the tab (operator, 2026-10-13): a draft of the text, saved through the workspace write. While it is
  // open the tab does not reload under the person; a change on disk meanwhile is remembered and asked about on save.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [editorMode, setEditorMode] = useState<FileTabEditorMode>("rich");
  // An HTML file's switch (operator, 2026-10-13: "a switch on html files to be able to edit them and view them, like
  // md"): View runs the page, Source is its text in the code editor. Viewed while editing, the page runs the draft, so
  // a change can be seen before it is saved.
  const [htmlView, setHtmlView] = useState<"view" | "source">("view");
  const [saving, setSaving] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const editingRef = useRef(false);
  editingRef.current = editing;
  // The highlighted lines, until the person clears them (the workspace pop-up's behaviour, now the tab's).
  const lineKey = line ? `${target.path}:${line.start}-${line.end ?? ""}` : null;
  const [lineCleared, setLineCleared] = useState<string | null>(null);
  // Audio's visualiser, on or off, one choice across the site (the pop-up's switch, now on the band).
  const [visualiserEnabled, setVisualiserEnabled] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("oc:visualiser") !== "0";
    } catch {
      return true;
    }
  });
  const toggleVisualiser = useCallback(() => {
    setVisualiserEnabled((on) => {
      try {
        window.localStorage.setItem("oc:visualiser", on ? "0" : "1");
      } catch {
        // Storage unavailable: the choice lasts the page.
      }
      return !on;
    });
  }, []);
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
  const isHtmlFile = mimeType === "text/html" || /\.html?$/i.test(fileName);
  const usePowerPointPreview = isPowerPointMime(inferredMime);
  const useDirectStream = canStreamDirect(inferredMime) || usePowerPointPreview;

  // Relative-link resolution for markdown previews. Links and images are
  // authored relative to the file's own directory, but the preview renders
  // inside the SPA route -- so `./other.md` would 404. These resolve such hrefs
  // back to workspace paths: links re-open the preview in place, images stream
  // via a signed URL. See resolveMarkdownLink.ts.
  const baseDir = useMemo(() => dirnameOf(target.path), [target.path]);

  const handleOpenPath = onOpenPath;

  const resolveAssetUrl = useCallback(
    async (assetPath: string) => {
      const base = gateway.httpBaseUrl;
      if (!base || !gateway.token) throw new Error("Runtime unavailable");
      const u = new URL("/__jobs__/workspace-file", base);
      u.searchParams.set("workspaceId", target.workspaceId);
      u.searchParams.set("path", assetPath);
      return gateway.signedUrl(u.toString());
    },
    [gateway, target.workspaceId],
  );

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
    return () => {
      cancelled = true;
    };
  }, [
    target.workspaceId,
    target.path,
    gateway,
    useDirectStream,
    usePowerPointPreview,
    inferredMime,
    revision,
  ]);

  // Fetch file content for text-based types
  useEffect(() => {
    if (useDirectStream) return;

    const id = ++loadIdRef.current;
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);
    setMimeType(inferredMime);

    api
      .downloadNamedWorkspaceFile(target.workspaceId, target.path)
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
  useEffect(() => {
    hasLoadedOnce.current = false;
  }, [target.workspaceId, target.path]);

  useEffect(() => {
    if (refreshNonce === seenRefreshNonceRef.current) return;
    seenRefreshNonceRef.current = refreshNonce;
    setLoading(true);
    setRevision((r) => r + 1);
  }, [refreshNonce]);

  // Live reload: listen for workspace file change events (debounced)
  const handleEvent = useCallback(
    (event: { type: string; workspaceId?: string; payload?: Record<string, unknown> }) => {
      if (event.type !== "workspace.files.updated") return;
      if (event.workspaceId !== target.workspaceId) return;
      // A page also redraws when a file beside it changes: its CSS, JS and pictures are drawn with it.
      const reloads = isHtmlFile ? shouldReloadHtmlFilePreview(event.payload, target.path) : shouldReloadFilePreview(event.payload, target.path);
      if (!reloads) return;
      if (editingRef.current) {
        setChangedOnDisk(true);
        return;
      }
      bumpRevision();
    },
    [target.workspaceId, target.path, bumpRevision, isHtmlFile],
  );

  useOrchestrationEvents(handleEvent);

  // Manual refresh
  const canEdit = inBand && !useDirectStream && !loading && !error && isTextMime(mimeType);
  const startEditing = useCallback(() => {
    setDraft(content);
    setEditorMode("rich");
    setHtmlView("source");
    setChangedOnDisk(false);
    setEditing(true);
  }, [content]);
  /** Leave the editor with nothing kept: what is on disk shows again, read afresh if it changed meanwhile. */
  const endEditing = useCallback(() => {
    setEditing(false);
    setHtmlView("view");
    if (changedOnDisk) setRevision((r) => r + 1);
    setChangedOnDisk(false);
  }, [changedOnDisk]);
  const cancelEditing = useCallback(() => {
    if (draft !== content && !window.confirm("Discard your changes to this file?")) return;
    endEditing();
  }, [draft, content, endEditing]);
  // The HTML switch. View with nothing changed simply leaves the editor; with changes, the page runs the draft.
  const showHtmlPage = useCallback(() => {
    if (!editing) return;
    if (draft === content) endEditing();
    else setHtmlView("view");
  }, [editing, draft, content, endEditing]);
  const showHtmlSource = useCallback(() => {
    if (editing) setHtmlView("source");
    else startEditing();
  }, [editing, startEditing]);
  const saveEditing = useCallback(async () => {
    if (saving) return;
    if (
      changedOnDisk &&
      !window.confirm("This file changed while you were editing it, perhaps by the agent. Save your version over it?")
    ) {
      return;
    }
    setSaving(true);
    try {
      await api.uploadNamedWorkspaceFile(target.workspaceId, target.path, encodeTextToBase64(draft));
      setContent(draft);
      setEditing(false);
      setHtmlView("view");
      setChangedOnDisk(false);
      onSaved?.(target.path);
      toast.success(`Saved ${fileName}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "The file could not be saved.");
    } finally {
      setSaving(false);
    }
  }, [saving, changedOnDisk, api, target.workspaceId, target.path, draft, onSaved, fileName]);
  // Ctrl or Cmd + S saves while editing, inside this tab only.
  const onEditKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!editing || event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      void saveEditing();
    },
    [editing, saveEditing],
  );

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

  const clipboardEntry = useCallback(
    (): WorkspaceDirEntry => ({
      name: fileName,
      path: target.path,
      kind: "file",
      modifiedAt: new Date().toISOString(),
    }),
    [fileName, target.path],
  );

  const handleDownload = useCallback(async () => {
    // Direct-stream types (video/audio/image/PDF) can be arbitrarily large --
    // download through the streaming endpoint like the preview itself does;
    // the base64 RPC caps at 1GB and buffers the whole file through one
    // JSON-RPC frame.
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
      (onRenamed ?? onOpenPath)(dir ? `${dir}/${next}` : next);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to rename.");
    }
  }, [api, fileName, target.workspaceId, target.path, onRenamed, onOpenPath]);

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
    setClipboard({
      entries: [clipboardEntry()],
      sourceWorkspaceId: target.workspaceId,
      mode: "cut",
    });
    toast.success(`Cut "${fileName}"`);
  }, [setClipboard, clipboardEntry, target.workspaceId, fileName]);

  const handleCopy = useCallback(() => {
    setClipboard({
      entries: [clipboardEntry()],
      sourceWorkspaceId: target.workspaceId,
      mode: "copy",
    });
    toast.success(`Copied "${fileName}"`);
  }, [setClipboard, clipboardEntry, target.workspaceId, fileName]);

  // Download sits on the pill itself, not in this menu.
  const fileActions: RowAction[] = [
    {
      key: "rename",
      label: "Rename",
      icon: Pencil,
      onSelect: () => {
        void handleRename();
      },
    },
    { key: "cut", label: "Cut", icon: Scissors, onSelect: handleCut },
    { key: "copy", label: "Copy", icon: Copy, onSelect: handleCopy },
    {
      key: "delete",
      label: "Delete",
      icon: Trash2,
      destructive: true,
      onSelect: () => {
        void handleDelete();
      },
    },
  ];

  // Draggable floating controls
  const controlsRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{
    startX: number;
    startY: number;
    startRight: number;
    startBottom: number;
    currentRight: number;
    currentBottom: number;
  } | null>(null);
  const [pillPos, setPillPos] = usePillPosition();

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Only drag from the pill background, not the buttons
      if ((e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      dragState.current = {
        startX: e.clientX,
        startY: e.clientY,
        startRight: pillPos.right,
        startBottom: pillPos.bottom,
        currentRight: pillPos.right,
        currentBottom: pillPos.bottom,
      };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    },
    [pillPos.bottom, pillPos.right],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const drag = dragState.current;
      const controls = controlsRef.current;
      if (!drag || !controls) return;
      const parent = controls.parentElement;
      if (!parent) return;
      const parentWidth = parent.clientWidth;
      const parentHeight = parent.clientHeight;
      const pillWidth = controls.offsetWidth;
      const pillHeight = controls.offsetHeight;
      const deltaX = drag.startX - e.clientX;
      const right = Math.max(
        4,
        Math.min(parentWidth - pillWidth - 4, drag.startRight + deltaX),
      );
      const bottom = Math.max(
        4,
        Math.min(
          parentHeight - pillHeight - 4,
          drag.startBottom - (e.clientY - drag.startY),
        ),
      );
      drag.currentRight = right;
      drag.currentBottom = bottom;
      controls.style.right = `${right}px`;
      controls.style.bottom = `${bottom}px`;
    },
    [],
  );

  const onPointerUp = useCallback(() => {
    const drag = dragState.current;
    dragState.current = null;
    if (!drag) return;
    const next = { right: drag.currentRight, bottom: drag.currentBottom };
    setPillPos(next);
    savePillPos(next);
  }, [setPillPos]);

  const htmlPreviewing = editing && isHtmlFile && htmlView === "view";
  const htmlSwitch =
    inBand && isHtmlFile && (editing || canEdit) ? (
      <div role="group" aria-label="View the page or edit its source" className="flex items-center gap-0.5 rounded-full bg-muted p-0.5 [corner-shape:round]">
        {(
          [
            { key: "view", label: "View", Icon: Eye, active: !editing || htmlView === "view", onClick: showHtmlPage },
            { key: "source", label: "Source", Icon: Code, active: editing && htmlView === "source", onClick: showHtmlSource },
          ] as const
        ).map(({ key, label, Icon, active, onClick }) => (
          <button
            key={key}
            type="button"
            onClick={onClick}
            aria-pressed={active}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-medium transition-colors [corner-shape:round]",
              active ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
    ) : null;

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card">
      {/* Floating controls, on the floating surface (preview-controls.ts). Hidden on mobile -- there the chat/preview
          tab bar carries an inline refresh and the tab itself is the way back,
          so the floating pill is just clutter. */}
      {inBand && editing ? (
        <PanelBandControls slot={bandSlot}>
          {htmlSwitch}
          {htmlPreviewing && draft !== content ? (
            <span className="px-1 text-xs text-muted-foreground" role="status">
              Not saved yet
            </span>
          ) : null}
          {changedOnDisk ? (
            <span className="px-1 text-xs text-muted-foreground" role="status">
              Changed on disk
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void saveEditing()}
            disabled={saving}
            className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 [corner-shape:round]"
            title="Save (Ctrl or Cmd + S)"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
            Save
          </button>
          <button type="button" onClick={cancelEditing} className={PANEL_BAND_BUTTON} title="Cancel editing" aria-label="Cancel editing">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </PanelBandControls>
      ) : inBand ? (
        <PanelBandControls slot={bandSlot}>
          {isHtmlFile ? (
            htmlSwitch
          ) : canEdit ? (
            <button type="button" onClick={startEditing} className={PANEL_BAND_BUTTON} title="Edit" aria-label={`Edit ${fileName}`}>
              <Pencil className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          {mimeType.startsWith("audio/") ? (
            <button
              type="button"
              onClick={toggleVisualiser}
              className={PANEL_BAND_BUTTON}
              title={visualiserEnabled ? "Hide the visualiser" : "Show the visualiser"}
              aria-label="Visualiser"
              aria-pressed={visualiserEnabled}
            >
              <AudioLines className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          <button type="button" onClick={handleRefresh} className={PANEL_BAND_BUTTON} title="Refresh" aria-label="Refresh preview">
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => {
              void handleDownload();
            }}
            disabled={downloading}
            className={PANEL_BAND_BUTTON}
            title={downloading ? "Downloading..." : "Download"}
            aria-label={`Download ${fileName}`}
          >
            <Download className="h-4 w-4" aria-hidden="true" />
          </button>
          <RowActionsDropdown
            items={fileActions}
            ariaLabel={`Actions for ${fileName}`}
            trigger={
              <button type="button" className={PANEL_BAND_BUTTON} title="More actions" aria-label="More actions">
                <MoreVertical className="h-4 w-4" />
              </button>
            }
          />
        </PanelBandControls>
      ) : !isMobile && (
        <div
          ref={controlsRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          className={`absolute z-20 ${PREVIEW_CONTROLS_SURFACE}`}
          style={{ bottom: pillPos.bottom, right: pillPos.right }}
        >
          <GripVertical className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <button
            type="button"
            onClick={handleRefresh}
            className={PREVIEW_CONTROL_BUTTON}
            title="Refresh"
            aria-label="Refresh preview"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => {
              void handleDownload();
            }}
            disabled={downloading}
            className={`${PREVIEW_CONTROL_BUTTON} disabled:opacity-50`}
            title={downloading ? "Downloading..." : "Download"}
            aria-label={`Download ${fileName}`}
          >
            <Download className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className={PREVIEW_CONTROL_BUTTON}
            title="Close preview"
            aria-label="Close preview"
          >
            <X className="h-3.5 w-3.5" />
          </button>
          <RowActionsDropdown
            items={fileActions}
            ariaLabel={`Actions for ${fileName}`}
            trigger={
              <button
                type="button"
                className={`${PREVIEW_CONTROL_BUTTON} cursor-pointer`}
                title="More actions"
              >
                <MoreVertical className="h-4 w-4" />
              </button>
            }
          />
        </div>
      )}

      {/* Content */}
      <div className="flex-1 min-h-0" onKeyDown={onEditKeyDown}>
        {editing && !htmlPreviewing ? (
          <FileTabEditor
            value={draft}
            onChange={setDraft}
            fileName={fileName}
            mimeType={mimeType}
            editorMode={editorMode}
            onEditorModeChange={setEditorMode}
            assets={mdLinkResolver}
          />
        ) : loading ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : error ? (
          <MissingFileOr error={error} noun="file" className="h-full">
            <div className="flex h-full items-center justify-center px-6 text-center">
              <p className="text-sm text-destructive">{error}</p>
            </div>
          </MissingFileOr>
        ) : line && lineKey !== lineCleared && isTextMime(mimeType) && !editing ? (
          <div className="h-full overflow-y-auto">
            <LineHighlightView content={content} start={line.start} end={line.end} onDismiss={() => setLineCleared(lineKey)} />
          </div>
        ) : (
          <FileViewer
            // An HTML page viewed while its source is being edited runs the draft (the switch above).
            content={htmlPreviewing ? draft : content}
            mimeType={mimeType}
            fileName={fileName}
            directUrl={signedUrl}
            className="h-full"
            wideMode={mode === "wide"}
            mdLinkResolver={mdLinkResolver}
            visualiserEnabled={visualiserEnabled}
          />
        )}
      </div>
    </div>
  );
}
