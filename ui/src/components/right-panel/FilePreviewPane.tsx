import {
  AudioLines,
  Code,
  Copy,
  Download,
  Eye,
  GripVertical,
  History,
  Info,
  Loader2,
  MoreVertical,
  Pencil,
  Scissors,
  Trash2,
  X,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import FileViewer from "@/components/workspace/FileViewer";
import { htmlAssetPaths } from "@/components/workspace/html-asset-urls";
import { hasBlockedScripts } from "@/components/workspace/html-blocked-scripts";
import { dirnameOf } from "@/components/workspace/resolveMarkdownLink";
import { useClipboard } from "@/contexts/ClipboardContext";
import { useGateway } from "@/gateway/hooks";
import { useJobsApi, type WorkspaceDirEntry } from "@/gateway/jobsApi";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  base64ToBytes,
  decodeDownloadedFile,
  encodeTextFile,
  inferMimeType,
  isPowerPointMime,
  isTextMime,
  type TextFileFormat,
} from "@/lib/file-mime";
import { restoreLineEnds, withLf } from "@/lib/line-ends";
import { isModelMime } from "@/lib/model-formats";
import { workspaceLinkKind } from "@/lib/workspace-link-kind";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { PREVIEW_CONTROL_BUTTON, PREVIEW_CONTROLS_SURFACE } from "./preview-controls";
import { usePillPosition, savePillPos } from "./preview-pill-position";
import {
  buildPreviewRefreshUrl,
  htmlAssetsMayHaveChanged,
  shouldReloadFilePreview,
  shouldReloadHtmlFilePreview,
} from "./preview-utils";
import { FileTabEditor, type FileTabEditorMode } from "./FileTabEditor";
import { useFileExportActions } from "./useFileExportActions";
import { useFileTabDraft } from "./useFileTabDraft";
import LineHighlightView from "@/components/workspace/LineHighlightView";
import { MissingFileOr } from "@/components/MissingFileNotice";
import { ViewerLoading } from "@/components/workspace/viewers/ViewerLoading";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import { QuietScroller } from "@/components/QuietScroller";
import { anchorScroller } from "@/lib/reading-anchor/dom";
import type { ReadingAnchor } from "@/lib/reading-anchor/geometry";
import { AnchorHandoffContext, useAnchorHandoffState } from "./anchor-handoff";
import { canShowPlace, placeAtDoubleClick, readingPlace, showReadingPlace } from "./reading-place";
import type { PreviewMode, PreviewTarget } from "./RightPanelContext";

// ---------------------------------------------------------------------------
// MIME helpers
// ---------------------------------------------------------------------------

function canStreamDirect(mimeType: string): boolean {
  const m = mimeType.split(";")[0].trim().toLowerCase();
  return (
    m.startsWith("audio/") ||
    m.startsWith("image/") ||
    m.startsWith("video/") ||
    m === "application/pdf" ||
    isModelMime(m)
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface FilePreviewPaneProps {
  target: PreviewTarget;
  mode: PreviewMode;
  /** Whether this tab is currently shown; hidden audio tabs defer loading until first shown. */
  visible?: boolean;
  onClose: () => void;
  refreshNonce?: number;
  /** Where a Markdown link to another workspace file goes: a file tab opens it in a tab of its own, a Files tab in place. */
  onOpenPath: (path: string) => void;
  /** The file was renamed: where the pane goes to follow it. A file tab moves to the new path; without it, `onOpenPath`. */
  onRenamed?: (path: string) => void;
  /** The person edited and saved the file in its tab; the tab tells the agent (private-repo/1p/plans/panels/ ruling 33). */
  onSaved?: (path: string) => void;
  /** Lines to highlight and scroll to: a search hit, or a line the agent opened the file at. */
  line?: { start: number; end?: number } | null;
  /**
   * The file tab's sharing (private-repo/1p/plans/shared-documents/): `menuItem` is the More
   * menu's Sharing submenu; `onSendChanges` adds Send changes before Save while
   * editing, which saves first and opens the send only once the write succeeded
   * (D19). Absent beside no chat.
   */
  sharing?: { menuItem?: RowAction; onSendChanges?: () => void };
}

const EVENT_DEBOUNCE_MS = 250;
// An HTML tab waits longer: a page's agent often writes the page and several pictures in quick succession, and each redraw restarts the frame.
const HTML_EVENT_DEBOUNCE_MS = 500;
const NO_PATHS: ReadonlySet<string> = new Set();

/**
 * The file menu's nub, the one every dropdown wears (DropdownMenuContent's
 * `arrow`, private-repo/1p/plans/ui-shell/ B45), pointing at the dots. The nub keeps clear
 * of the menu's ends only by the menu's 14px corner radius rather than the
 * default 40px: the dots sit near the panel's right edge (the last button of
 * the floating pill, a few buttons from the band's end), where the window's
 * edge holds the menu back and Radix hides a nub it cannot centre.
 */
const FILE_MENU_NUB = { arrow: true, arrowPadding: 14 } as const;

export default function FilePreviewPane({
  target,
  mode,
  visible = true,
  onClose,
  refreshNonce = 0,
  onOpenPath,
  onRenamed,
  onSaved,
  sharing,
  line = null,
}: FilePreviewPaneProps) {
  // Inside the panels host the controls go on the band (private-repo/1p/plans/panels/ B5); elsewhere the pill floats as before.
  const bandSlot = usePanelControlsSlot();
  const inBand = bandSlot !== undefined;
  const gateway = useGateway();
  const api = useJobsApi();
  const isMobile = useIsMobile();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState("");
  // Set when the file's bytes are text that can be edited, judged by the bytes and not the name, with how they were
  // written (encoding, byte-order mark, line ends) so a save writes them back the same way (decodeDownloadedFile).
  const [textFormat, setTextFormat] = useState<TextFileFormat | null>(null);
  // The text as the editors hold it. `content` keeps the file's own line ends, and a save gives each line its own back:
  // given a carriage return, the rich editor rewrites the Markdown of blocks nobody changed (lib/line-ends.ts).
  const editableText = useMemo(() => withLf(content), [content]);
  // Editing in the tab (operator, 2026-10-13): a draft of the text, saved through the workspace write. While it is
  // open the tab does not reload under the person; a change on disk meanwhile is remembered and asked about on save.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // The draft outlasts the pane (lib/file-tab-drafts.ts). `draftIsBack`: the editor opened with a kept one, and the
  // notice over it has Save and Discard in place of the band's.
  const drafts = useFileTabDraft(target);
  // New each time a file is opened in this pane, the same file too, so a slow save can tell whether it was left.
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [draftIsBack, setDraftIsBack] = useState(false);
  const [editorMode, setEditorMode] = useState<FileTabEditorMode>("rich");
  // An HTML file's switch (operator, 2026-10-13: "a switch on html files to be able to edit them and view them, like
  // md"): View runs the page, Source is its text in the code editor. Viewed while editing, the page runs the draft, so
  // a change can be seen before it is saved.
  const [htmlView, setHtmlView] = useState<"view" | "source">("view");
  const [saving, setSaving] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const editingRef = useRef(false);
  editingRef.current = editing;
  // The reader's place, handed between the reading view and the editors as they take each other's place, so starting
  // to edit, saving, switching editor and reloading keep the same text in view (operator, 2026-10-19: the page jumped
  // to the start of the document). Read from the reading view while no editor is on screen.
  const contentRef = useRef<HTMLDivElement>(null);
  const handoff = useAnchorHandoffState(() => readingPlace(contentRef.current));
  // The file's text as this tab last read it into the editor or wrote it from there: a change on disk while editing
  // is measured against it, so the echo of the tab's own save is not taken for someone else's change.
  const editBaseRef = useRef("");
  // Set when a file the page loads changed while the tab was being edited, so leaving the editor redraws the page.
  const assetsChangedWhileEditingRef = useRef(false);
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

  // Another file in the same pane (a Files tab stepping to the next file) starts from nothing, in the same render:
  // the last file's text, editability and draft must never be offered, or saved, under the new file's name.
  const targetKey = `${target.workspaceId}\n${target.path}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const [shownTargetKey, setShownTargetKey] = useState(targetKey);
  // Hidden audio tabs wait until their first showing before loading, then stay loaded when switched away.
  const [shownOnce, setShownOnce] = useState(visible);
  if (shownTargetKey !== targetKey) {
    setShownTargetKey(targetKey);
    setShownOnce(visible);
    setLoading(true);
    setError(null);
    setContent("");
    setTextFormat(null);
    setSignedUrl(undefined);
    setEditing(false);
    setDraft("");
    setDraftIsBack(false);
    setChangedOnDisk(false);
    handoff.drop();
  } else if (visible && !shownOnce) {
    setShownOnce(true);
  }

  // Revision counter -- bumped by FS change events to trigger reload.
  const [revision, setRevision] = useState(0);
  const [contentRevision, setContentRevision] = useState(0);
  const revisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bumpRevision = useCallback((delayMs: number) => {
    if (revisionTimerRef.current) clearTimeout(revisionTimerRef.current);
    revisionTimerRef.current = setTimeout(() => {
      revisionTimerRef.current = null;
      setRevision((r) => r + 1);
    }, delayMs);
  }, []);
  // A redraw still waiting belongs to the file it was queued for, and one pane serves every file a Files tab steps
  // through: it is dropped with the file, and with the pane.
  useEffect(
    () => () => {
      if (revisionTimerRef.current) clearTimeout(revisionTimerRef.current);
      revisionTimerRef.current = null;
    },
    [target.workspaceId, target.path],
  );
  const loadIdRef = useRef(0);
  const hasLoadedOnce = useRef(false);
  const seenRefreshNonceRef = useRef(refreshNonce);

  const fileName = useMemo(() => {
    const parts = target.path.replace(/\\/g, "/").split("/");
    return parts[parts.length - 1] || target.path;
  }, [target.path]);

  const inferredMime = useMemo(() => inferMimeType(fileName), [fileName]);
  const isAudioFile = inferredMime.split(";")[0].trim().toLowerCase().startsWith("audio/");
  const deferAudioLoad = isAudioFile && !shownOnce;
  const isHtmlFile = mimeType === "text/html" || /\.html?$/i.test(fileName);
  const usePowerPointPreview = isPowerPointMime(inferredMime);
  const useDirectStream = canStreamDirect(inferredMime) || usePowerPointPreview;
  // An archive has no viewer, only the download card: it gets a signed download link, and its bytes (up to 1 GB)
  // are never pulled through the RPC just to draw a button.
  const downloadOnly = !useDirectStream && workspaceLinkKind({ path: fileName, preview: "standard" }) === "archive";

  // Relative-link resolution for markdown previews. Links and images are
  // authored relative to the file's own directory, but the preview renders
  // inside the SPA route -- so `./other.md` would 404. These resolve such hrefs
  // back to workspace paths: links re-open the preview in place, images stream
  // via a signed URL. See resolveMarkdownLink.ts.
  const baseDir = useMemo(() => dirnameOf(target.path), [target.path]);

  // The files an HTML page loads, named once per text it was read as, after the text is drawn rather than while it is.
  // The change handler reads them through the ref, so it is not rebuilt (and the event feed not re-subscribed) when they
  // change. The parse is shared with the page's own rewrite (html-asset-urls.ts).
  const assetPathsRef = useRef<ReadonlySet<string>>(NO_PATHS);
  useEffect(() => {
    assetPathsRef.current = isHtmlFile ? htmlAssetPaths(content, baseDir) : NO_PATHS;
  }, [isHtmlFile, content, baseDir]);

  // One function for the pane's life that calls the latest `onOpenPath`. The tab's parent hands a new one whenever the
  // panels' state changes, and saving the scroll position as the reader scrolls changes it: a new one here rebuilt the
  // Markdown preview's components, so every picture remounted and fetched a newly signed link, and blinked (operator,
  // 2026-11-07: "the included pictures blink as I scroll").
  const onOpenPathRef = useRef(onOpenPath);
  onOpenPathRef.current = onOpenPath;
  const handleOpenPath = useCallback((path: string) => onOpenPathRef.current(path), []);

  // A file in any workspace, for a picture whose `workspace://` link names one (the print view).
  const resolveWorkspaceFileUrl = useCallback(
    async (workspaceId: string, assetPath: string) => {
      const base = gateway.httpBaseUrl;
      if (!base || !gateway.token) throw new Error("Runtime unavailable");
      const u = new URL("/__jobs__/workspace-file", base);
      u.searchParams.set("workspaceId", workspaceId);
      u.searchParams.set("path", assetPath);
      return gateway.signedUrl(u.toString());
    },
    [gateway],
  );

  const resolveAssetUrl = useCallback(
    (assetPath: string) => resolveWorkspaceFileUrl(target.workspaceId, assetPath),
    [resolveWorkspaceFileUrl, target.workspaceId],
  );

  const mdLinkResolver = useMemo(
    () => ({ baseDir, onOpenPath: handleOpenPath, resolveAssetUrl }),
    [baseDir, handleOpenPath, resolveAssetUrl],
  );

  const printAssets = useMemo(
    () => ({ baseDir, resolveAssetUrl, resolveWorkspaceFileUrl }),
    [baseDir, resolveAssetUrl, resolveWorkspaceFileUrl],
  );

  // Build signed URL for direct-stream types, and the download link for an archive
  useEffect(() => {
    if (!hasLoadedOnce.current) setSignedUrl(undefined);
    if (!useDirectStream && !downloadOnly) return;
    if (deferAudioLoad) return;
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
        let href = buildPreviewRefreshUrl(signed, String(revision));
        if (downloadOnly) {
          // Outside the signature, as the Download button's own link: the server answers with an attachment.
          const link = new URL(href);
          link.searchParams.set("download", "1");
          link.searchParams.set("filename", fileName);
          href = link.toString();
        }
        setSignedUrl(href);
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
    downloadOnly,
    deferAudioLoad,
    usePowerPointPreview,
    inferredMime,
    fileName,
    revision,
  ]);

  // Fetch file content for text-based types
  useEffect(() => {
    if (useDirectStream || downloadOnly) return;

    const id = ++loadIdRef.current;
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);
    setMimeType(inferredMime);

    api
      .downloadNamedWorkspaceFile(target.workspaceId, target.path)
      .then((result) => {
        if (loadIdRef.current !== id) return;
        const serverMime = result.mimeType || "application/octet-stream";
        // Any text file is text, whatever its name: a Dockerfile shows and edits as text, a binary keeps its viewer.
        const file = decodeDownloadedFile(result.contentBase64, serverMime === "application/octet-stream" ? inferredMime : serverMime);
        setMimeType(file.mimeType);
        setContent(file.content);
        // Remount the HTML frame when this download answers a new revision, even when the text is identical (a picture
        // the page loads changed). The revision moves only for a change that reaches the page (handleEvent), a refresh
        // or the end of an edit, so a download re-run for any other reason keeps the frame.
        setContentRevision(revision);
        setTextFormat(file.format);
        // The person opened the file: edits kept from before come back. Not on a later reload, under a reader.
        if (!hasLoadedOnce.current && file.format && openKeptDraftRef.current(withLf(file.content))) handoff.openQuietly();
        hasLoadedOnce.current = true;
        setLoading(false);
      })
      .catch((err) => {
        if (loadIdRef.current !== id) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    // A download still in flight when the file changes (to one that streams, too) must not land on the next file.
    return () => {
      loadIdRef.current += 1;
    };
  }, [target.workspaceId, target.path, api, useDirectStream, downloadOnly, inferredMime, revision, handoff]);

  // Reset loaded state when target changes
  useEffect(() => {
    hasLoadedOnce.current = false;
  }, [target.workspaceId, target.path]);

  useEffect(() => {
    if (refreshNonce === seenRefreshNonceRef.current) return;
    seenRefreshNonceRef.current = refreshNonce;
    // The reload redraws the reading view from nothing: keep its place. An editor open meanwhile is left alone.
    if (!editingRef.current) handoff.hold();
    setLoading(true);
    setRevision((r) => r + 1);
  }, [refreshNonce, handoff]);

  // While editing, a change event is checked against the file's text as the tab last read or wrote it: the tab's own
  // save comes back as an event too, and a page's neighbours (its CSS) change without the page itself changing.
  const checkChangedOnDisk = useCallback(async () => {
    const key = targetKey;
    let changed = true;
    try {
      const result = await api.downloadNamedWorkspaceFile(target.workspaceId, target.path);
      const serverMime = result.mimeType || "application/octet-stream";
      const file = decodeDownloadedFile(result.contentBase64, serverMime === "application/octet-stream" ? inferredMime : serverMime);
      changed = withLf(file.content) !== editBaseRef.current;
    } catch {
      // Unreadable now: say it may have changed, as before.
    }
    if (changed && editingRef.current && targetKeyRef.current === key) setChangedOnDisk(true);
  }, [targetKey, api, target.workspaceId, target.path, inferredMime]);

  // Live reload: listen for workspace file change events (debounced)
  const handleEvent = useCallback(
    (event: { type: string; workspaceId?: string; payload?: Record<string, unknown> }) => {
      if (event.type !== "workspace.files.updated") return;
      if (event.workspaceId !== target.workspaceId) return;
      // A page also redraws when a file it loads changes (its CSS, JS and pictures), and for no other file beside it:
      // each redraw remounts the frame, which loses the reader's scroll and the page's script state.
      const reloads = isHtmlFile
        ? shouldReloadHtmlFilePreview(event.payload, target.path, assetPathsRef.current)
        : shouldReloadFilePreview(event.payload, target.path);
      if (!reloads) return;
      if (editingRef.current) {
        // The text is compared on disk (checkChangedOnDisk); a picture or stylesheet it loads is not part of it.
        if (isHtmlFile && htmlAssetsMayHaveChanged(event.payload, assetPathsRef.current)) assetsChangedWhileEditingRef.current = true;
        void checkChangedOnDisk();
        return;
      }
      bumpRevision(isHtmlFile ? HTML_EVENT_DEBOUNCE_MS : EVENT_DEBOUNCE_MS);
    },
    [target.workspaceId, target.path, bumpRevision, isHtmlFile, checkChangedOnDisk],
  );

  useOrchestrationEvents(handleEvent);

  const canEdit = inBand && !useDirectStream && !loading && !error && textFormat !== null;
  // An HTML page viewed while its source is being edited: the page runs the draft, in its frame.
  const htmlPreviewing = editing && isHtmlFile && htmlView === "view";
  /** Open the editor with `text`, on a file that now reads `fileText`. */
  const openEditor = useCallback(
    (text: string, fileText: string) => {
      editBaseRef.current = fileText;
      // The agent's highlighted lines give way once the person edits: back from the editor, the highlight would
      // scroll itself to the middle of the view rather than stay where they were.
      if (lineKey) setLineCleared(lineKey);
      setDraft(text);
      setDraftIsBack(false);
      setEditorMode("rich");
      setHtmlView("source");
      setChangedOnDisk(false);
      assetsChangedWhileEditingRef.current = false;
      setEditing(true);
    },
    [lineKey],
  );
  /** Open the editor with the edits kept from before, when there are any. */
  const openKeptDraft = (fileText: string): boolean => {
    const kept = inBand ? drafts.open(fileText) : null;
    if (!kept) return false;
    openEditor(kept.text, fileText);
    setDraftIsBack(true);
    // Save asks before it writes over what changed meanwhile.
    setChangedOnDisk(kept.fileChanged);
    return true;
  };
  const openKeptDraftRef = useRef(openKeptDraft);
  openKeptDraftRef.current = openKeptDraft;
  /** Open the editor at `place` (a double-click), else at the text at the top of the reading view. */
  const startEditing = useCallback(
    (place?: ReadingAnchor | null) => {
      handoff.hold(place);
      if (!openKeptDraftRef.current(editableText)) openEditor(editableText, editableText);
    },
    [editableText, handoff, openEditor],
  );
  const changeDraft = useCallback(
    (text: string) => {
      setDraft(text);
      drafts.keep(text, editBaseRef.current);
    },
    [drafts],
  );
  /**
   * Whether leaving the editor must redraw the page: its frame stayed up running the draft while a file it loads
   * changed, and the text it shows stays as it is (`textStays`: the draft is saved, or was saved already), so nothing
   * else would redraw it. A frame taken down for the source view, or one that shows other text, is drawn afresh on
   * leaving. Reads and clears what the events noted.
   */
  const redrawAfterEditing = useCallback(
    (textStays: boolean) => {
      const stale = assetsChangedWhileEditingRef.current && htmlPreviewing && textStays;
      assetsChangedWhileEditingRef.current = false;
      return stale;
    },
    [htmlPreviewing],
  );
  /** Leave the editor with nothing kept: what is on disk shows again, read afresh if it changed meanwhile. */
  const endEditing = useCallback(() => {
    handoff.hold();
    drafts.discard();
    setEditing(false);
    setDraftIsBack(false);
    setHtmlView("view");
    if (changedOnDisk || redrawAfterEditing(draft === editableText)) setRevision((r) => r + 1);
    setChangedOnDisk(false);
  }, [changedOnDisk, draft, drafts, editableText, handoff, redrawAfterEditing]);
  const cancelEditing = useCallback(() => {
    if (draft !== editableText && !window.confirm("Discard your changes to this file?")) return;
    endEditing();
  }, [draft, editableText, endEditing]);
  // The HTML switch. View with nothing changed simply leaves the editor; with changes, the page runs the draft.
  const showHtmlPage = useCallback(() => {
    if (!editing) return;
    if (draft === editableText) {
      endEditing();
      return;
    }
    handoff.hold();
    setHtmlView("view");
  }, [editing, draft, editableText, endEditing, handoff]);
  const showHtmlSource = useCallback(() => {
    if (editing) setHtmlView("source");
    else startEditing();
  }, [editing, startEditing]);
  const changeEditorMode = useCallback(
    (next: FileTabEditorMode) => {
      if (next === editorMode) return;
      handoff.hold();
      setEditorMode(next);
    },
    [editorMode, handoff],
  );
  /**
   * Save the draft. Ctrl or Cmd + S keeps the editor open with its scroll and caret where they are, as a keyboard save
   * does in any editor; Save on the band saves and returns to the reading view at the same place, unless more was typed
   * while it was saving: those words are not in the file yet, so the editor stays open with them.
   */
  const saveEditing = useCallback(async (close: boolean): Promise<boolean> => {
    if (saving) return false;
    if (
      changedOnDisk &&
      !window.confirm("This file changed while you were editing it, perhaps by the agent. Save your version over it?")
    ) {
      return false;
    }
    if (!textFormat) return false;
    // The save's own echo from disk must read as unchanged, and it can arrive before the write's reply does.
    const previousBase = editBaseRef.current;
    editBaseRef.current = draft;
    const saved = restoreLineEnds(content, draft);
    setSaving(true);
    drafts.saving(true);
    try {
      await api.uploadNamedWorkspaceFile(target.workspaceId, target.path, encodeTextFile(saved, textFormat));
      toast.success(`Saved ${fileName}`);
      onSaved?.(target.path);
      const typedMore = drafts.saved(draft);
      // The pane moved on while this one saved, to another file or there and back: nothing of this draft belongs on it.
      if (draftsRef.current !== drafts) return true;
      setContent(saved);
      setChangedOnDisk(false);
      setDraftIsBack(false);
      if (close && !typedMore) {
        handoff.hold();
        setEditing(false);
        setHtmlView("view");
        if (redrawAfterEditing(true)) setRevision((r) => r + 1);
      }
      return true;
    } catch (err) {
      drafts.notSaved(previousBase);
      if (draftsRef.current === drafts) editBaseRef.current = previousBase;
      toast.error(err instanceof Error ? err.message : "The file could not be saved.");
      return false;
    } finally {
      setSaving(false);
      drafts.saving(false);
    }
  }, [saving, changedOnDisk, textFormat, api, target.workspaceId, target.path, content, draft, drafts, onSaved, fileName, handoff, redrawAfterEditing]);
  // Ctrl or Cmd + S saves while editing, inside this tab only, and keeps editing.
  const onEditKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!editing || event.key.toLowerCase() !== "s" || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      void saveEditing(false);
    },
    [editing, saveEditing],
  );
  // A double-click in the text opens the editor with the caret on the clicked character.
  const onReadingDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (editing || !canEdit || isHtmlFile) return;
      const place = placeAtDoubleClick(contentRef.current, event, content);
      if (place) startEditing(place);
    },
    [editing, canEdit, isHtmlFile, content, startEditing],
  );

  const handleRefresh = useCallback(() => {
    handoff.hold();
    setLoading(true);
    setRevision((r) => r + 1);
  }, [handoff]);

  // The reading view drawn again (after an editor, or a reload) opens at the place waiting for it. An HTML page in its
  // frame cannot show one, so the place waits for the source editor coming back.
  const readingShown = !loading && !error && (!editing || htmlPreviewing);
  const linesShown = Boolean(line) && lineKey !== lineCleared && isTextMime(mimeType) && !editing;
  const pageShown = isHtmlFile && readingShown && !linesShown;
  const pageText = htmlPreviewing ? draft : editableText;
  const scriptsBlocked = useMemo(() => pageShown && hasBlockedScripts(pageText), [pageShown, pageText]);
  // The page whose line about its scripts the person closed: it stays closed for as long as this tab is open.
  const [scriptsLineClosed, setScriptsLineClosed] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (!readingShown || !handoff.waiting() || !canShowPlace(contentRef.current)) return;
    const place = handoff.take();
    if (place) showReadingPlace(contentRef.current, place);
  });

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
    if ((useDirectStream || downloadOnly) && signedUrl) {
      const u = new URL(signedUrl);
      // A PowerPoint preview URL serves a converted PDF. Downloads must keep
      // returning the original editable deck, and the preview's signature
      // covers `preview`, so the deck's URL is signed afresh without it.
      const signedForPreview = u.searchParams.has("preview");
      u.searchParams.delete("preview");
      u.searchParams.set("download", "1");
      u.searchParams.set("filename", fileName);
      const href = signedForPreview ? await gateway.signedUrl(u.toString()) : u.toString();
      const link = document.createElement("a");
      link.href = href;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      return;
    }
    setDownloading(true);
    try {
      const result = await api.downloadNamedWorkspaceFile(target.workspaceId, target.path);
      const bytes = base64ToBytes(result.contentBase64);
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
  }, [api, gateway, fileName, target.workspaceId, target.path, useDirectStream, downloadOnly, signedUrl]);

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

  // Print and "Download as PDF" for the files that convert (useFileExportActions); the download itself sits on the
  // pill, not in this menu.
  const exportActions = useFileExportActions({
    workspaceId: target.workspaceId,
    path: target.path,
    fileName,
    mimeType,
    content,
    directUrl: signedUrl,
    assets: printAssets,
    ready: !loading && !error && !editing,
    downloadOriginal: () => {
      void handleDownload();
    },
  });
  const fileActions: RowAction[] = [
    ...exportActions,
    {
      key: "rename",
      label: "Rename",
      icon: Pencil,
      separatorBefore: exportActions.length > 0,
      onSelect: () => {
        void handleRename();
      },
    },
    { key: "cut", label: "Cut", icon: Scissors, onSelect: handleCut },
    { key: "copy", label: "Copy", icon: Copy, onSelect: handleCopy },
    ...(sharing?.menuItem ? [{ ...sharing.menuItem, separatorBefore: true }] : []),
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
          {htmlPreviewing && draft !== editableText ? (
            <span className="px-1 text-xs text-muted-foreground" role="status">
              Not saved yet
            </span>
          ) : null}
          {changedOnDisk && !draftIsBack ? (
            <span className="px-1 text-xs text-muted-foreground" role="status">
              Changed on disk
            </span>
          ) : null}
          {sharing?.onSendChanges ? (
            <button
              type="button"
              onClick={() => {
                const send = sharing.onSendChanges;
                // Nothing is sent before the local write succeeded (D19).
                void saveEditing(true).then((saved) => {
                  if (saved) send?.();
                });
              }}
              disabled={saving}
              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50 [corner-shape:round]"
              title="Save, then send this file to the share"
            >
              Send changes
            </button>
          ) : null}
          {draftIsBack ? null : (
            <>
              <button
                type="button"
                onClick={() => void saveEditing(true)}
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
            </>
          )}
        </PanelBandControls>
      ) : inBand ? (
        <PanelBandControls slot={bandSlot}>
          {isHtmlFile ? (
            htmlSwitch
          ) : canEdit ? (
            <button type="button" onClick={() => startEditing()} className={PANEL_BAND_BUTTON} title="Edit" aria-label={`Edit ${fileName}`}>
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
            // As wide as its rows: "Download as PDF" can carry what the host is missing beside it.
            contentClassName="w-max min-w-44"
            {...FILE_MENU_NUB}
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
            contentClassName="w-max min-w-44"
            {...FILE_MENU_NUB}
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

      {scriptsBlocked && scriptsLineClosed !== targetKey ? (
        <div role="note" className="flex shrink-0 items-start gap-2 border-b border-border bg-muted px-4 py-2 text-xs text-muted-foreground">
          <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            Some of this page's scripts don't run here, so parts of it may be missing. To use the whole page, ask your agent
            to host it.
          </span>
          <button
            type="button"
            onClick={() => setScriptsLineClosed(targetKey)}
            aria-label="Hide this notice"
            title="Hide this notice"
            className="-my-0.5 grid h-5 w-5 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {editing && draftIsBack ? (
        <div className="shrink-0 border-b border-border p-3">
          <Notice role="status" className="items-center">
            <History aria-hidden="true" />
            <NoticeTitle>Your unsaved changes are back</NoticeTitle>
            <NoticeEnd className="flex items-center gap-1">
              <Button variant="outline" size="sm" className="h-7 px-3 text-xs" onClick={cancelEditing} disabled={saving}>
                Discard
              </Button>
              <Button size="sm" className="h-7 px-3 text-xs" onClick={() => void saveEditing(true)} disabled={saving}>
                Save
              </Button>
            </NoticeEnd>
            {changedOnDisk ? <NoticeText>The file has changed since.</NoticeText> : null}
          </Notice>
        </div>
      ) : null}

      {/* Content */}
      <div ref={contentRef} className="flex-1 min-h-0" onKeyDown={onEditKeyDown} onDoubleClick={onReadingDoubleClick}>
        {editing && !htmlPreviewing ? (
          <AnchorHandoffContext.Provider value={handoff}>
            <FileTabEditor
              value={draft}
              onChange={changeDraft}
              fileName={fileName}
              mimeType={mimeType}
              editorMode={editorMode}
              onEditorModeChange={changeEditorMode}
              assets={mdLinkResolver}
            />
          </AnchorHandoffContext.Provider>
        ) : deferAudioLoad ? null : loading ? (
          <ViewerLoading label="Loading file" />
        ) : error ? (
          <MissingFileOr error={error} noun="file" className="h-full">
            <div className="flex h-full items-center justify-center px-6 text-center">
              <p className="text-sm text-destructive">{error}</p>
            </div>
          </MissingFileOr>
        ) : line && linesShown ? (
          <QuietScroller frameClassName="h-full" className="overflow-y-auto" {...anchorScroller}>
            <LineHighlightView content={content} start={line.start} end={line.end} onDismiss={() => setLineCleared(lineKey)} />
          </QuietScroller>
        ) : (
          <FileViewer
            // An HTML page viewed while its source is being edited runs the draft (the switch above). It always runs in
            // LF, as the draft is, so saving a CR LF page gives its frame the same text and does not redraw it.
            content={htmlPreviewing ? draft : isHtmlFile ? editableText : content}
            mimeType={mimeType}
            fileName={fileName}
            directUrl={signedUrl}
            className="h-full"
            wideMode={mode === "wide"}
            mdLinkResolver={mdLinkResolver}
            htmlPreviewRevision={contentRevision}
            visualiserEnabled={visualiserEnabled}
          />
        )}
      </div>
    </div>
  );
}
