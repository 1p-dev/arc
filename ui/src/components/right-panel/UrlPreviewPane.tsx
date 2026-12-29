import { toast } from "sonner";
import {
  Bot,
  ClipboardCopy,
  ClipboardPaste,
  Download,
  Eye,
  ExternalLink,
  GripVertical,
  Loader2,
  MousePointer2,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useIsMobile } from "@/hooks/use-mobile";
import { PANEL_BAND_BUTTON, PanelBandControls, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { PREVIEW_CONTROL_BUTTON, PREVIEW_CONTROLS_SURFACE } from "./preview-controls";
import { usePillPosition, savePillPos } from "./preview-pill-position";
import { useHostedPageAssets } from "./hosted-page-files";
import { shouldReloadHostedPage } from "./preview-utils";

const FILE_EVENT_DEBOUNCE_MS = 300;
const BROWSER_LOGIN_STATUS_POLL_MS = 2_000;
const BROWSER_LOGIN_STATUS_TIMEOUT_MS = 5_000;
const BROWSER_LOGIN_PATH_PATTERN = /^(.*\/v1\/browser-login\/[A-Za-z0-9_-]+)\/(?:.*)?$/;
const BROWSER_CLIPBOARD_CHANNEL = "player-one.browser.clipboard.v1";
// A viewer without control cannot reach the remote clipboard. Every refusal on
// that path says so: a silent no-op reads as "copy-paste is broken", and the
// person retypes a secret by hand instead (#640).
const COPY_NEEDS_CONTROL_NOTICE = "Take control to copy from the browser";
const PASTE_NEEDS_CONTROL_NOTICE = "Take control to paste into the browser";
const CLIPBOARD_BLOCKED_NOTICE = "This browser blocked clipboard access";
const EMPTY_REMOTE_CLIPBOARD_NOTICE = "Copy text in the remote browser first";

type BrowserLoginDownload = {
  name: string;
  size: number;
  modifiedAt: string;
  url: string;
};

type BrowserControlState = {
  url: string;
  viewOnly: boolean;
  canRequestControl: boolean;
  controlRequested: boolean;
};

function parseBrowserLoginDownloads(value: unknown, statusUrl: string): BrowserLoginDownload[] {
  if (!Array.isArray(value)) return [];
  const statusOrigin = new URL(statusUrl, window.location.href).origin;
  return value.flatMap((item) => {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as BrowserLoginDownload).name !== "string" ||
      typeof (item as BrowserLoginDownload).size !== "number" ||
      typeof (item as BrowserLoginDownload).modifiedAt !== "string" ||
      typeof (item as BrowserLoginDownload).url !== "string"
    ) {
      return [];
    }
    try {
      const url = new URL((item as BrowserLoginDownload).url, statusUrl);
      if (url.origin !== statusOrigin || (url.protocol !== "http:" && url.protocol !== "https:")) {
        return [];
      }
      return [{ ...(item as BrowserLoginDownload), url: url.toString() }];
    } catch {
      return [];
    }
  });
}

function formatFileSize(bytes: number): string {
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1_024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
  return `${(bytes / 1_048_576).toFixed(bytes < 10_485_760 ? 1 : 0)} MB`;
}

function BrowserDownloadsMenu({ downloads }: { downloads: BrowserLoginDownload[] }) {
  const label = `${downloads.length} downloaded file${downloads.length === 1 ? "" : "s"}`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 items-center justify-center gap-1 rounded-full [corner-shape:round] px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title={`${label} ready to save`}
          aria-label={label}
        >
          <Download className="h-3.5 w-3.5" />
          <span>Save {downloads.length}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" side="bottom" className="z-[80] w-80 p-2">
        <div className="px-2 pb-1.5 pt-1">
          <div className="text-sm font-medium text-foreground">Downloaded files</div>
          <div className="text-xs text-muted-foreground">Click a file to save it again.</div>
        </div>
        <div className="max-h-64 space-y-0.5 overflow-y-auto">
          {downloads.map((download) => (
            <a
              key={`${download.url}:${download.modifiedAt}`}
              href={download.url}
              download={download.name}
              className="flex items-center gap-2 rounded-xl px-2 py-2 text-left transition-colors hover:bg-muted"
              aria-label={`Save ${download.name} to this device`}
            >
              <Download className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                {download.name}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatFileSize(download.size)}
              </span>
            </a>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function browserLoginEndpointUrl(
  url: string,
  endpoint: "hand-back" | "request-control" | "status",
): string | null {
  try {
    const parsed = new URL(url, window.location.href);
    const match = parsed.pathname.match(BROWSER_LOGIN_PATH_PATTERN);
    if (!match?.[1]) return null;
    parsed.pathname = `${match[1]}/${endpoint}`;
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

function browserLoginStartsViewOnly(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.searchParams.get("mode") === "observe";
  } catch {
    return false;
  }
}

function browserLoginOrigin(url: string): string | null {
  try {
    return new URL(url, window.location.href).origin;
  } catch {
    return null;
  }
}

async function writeSystemClipboard(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    // Fall back to the browser's legacy copy command below.
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("The browser blocked clipboard access");
}

interface UrlPreviewPaneProps {
  url: string;
  /**
   * Close the pane. Absent where there is no pane to close: the Sidekick
   * viewer window shows this same view on its own, and closing it is the
   * operating system's, so the pill carries no close button there.
   */
  onClose?: () => void;
  refreshNonce?: number;
  /**
   * Set when the runtime's pre-check detected that the target site blocks
   * iframe embedding (X-Frame-Options or a restrictive CSP frame-ancestors).
   * When present, the pane skips the iframe and renders a fallback card
   * instead of letting the browser fail silently.
   */
  block?: { reason: string; header?: string } | null;
  /**
   * Optional workspace to watch for `workspace.files.updated` events while
   * this URL is displayed. When set, a change to `watchPage` or to a file it
   * loads (debounced) bumps the iframe's reload key so the operator sees agent
   * edits without manually refreshing. Used for host_site mounts where the
   * URL is backed by a workspace dir. Null = no live-reload (arbitrary
   * external URLs).
   */
  watchWorkspaceId?: string | null;
  /** The page's file in that workspace. Null when it isn't known: then only a full sync reloads. */
  watchPage?: string | null;
  /** The folder of the site it belongs to, "" for the workspace's root. */
  watchFolder?: string;
  /**
   * Whether this URL may be treated as a managed browser session (the
   * browser-login view: take control, hand back, the clipboard bridge). The
   * path alone decides it otherwise, whatever the origin, so a tab sets it
   * only for a `browser` tab on Player One's own site (private-repo/1p/plans/panels/, the
   * 2026-10-13 review): a page tab on another origin with a look-alike path
   * gets no clipboard access and no controls.
   */
  browserLogin?: boolean;
  /** False while the tab is hidden: a hidden tab listens to no keys. */
  active?: boolean;
}

/** A video service's player (the runtime turns YouTube and Vimeo pages into these, private-repo/1p/plans/panels/). */
function isVideoPlayerUrl(url: string): boolean {
  try {
    const { hostname, pathname } = new URL(url, window.location.href);
    const host = hostname.replace(/^www\./, "");
    return (
      ((host === "youtube-nocookie.com" || host === "youtube.com") && pathname.startsWith("/embed/")) ||
      (host === "player.vimeo.com" && pathname.startsWith("/video/"))
    );
  } catch {
    return false;
  }
}

export default function UrlPreviewPane({
  url,
  onClose,
  refreshNonce = 0,
  block,
  watchWorkspaceId,
  watchPage = null,
  watchFolder = "",
  browserLogin = true,
  active = true,
}: UrlPreviewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Bumping this remounts the iframe element so the browser actually re-fetches.
  // A query-param cache-buster on src isn't reliable: many sites ignore unknown
  // params (HTTP cache short-circuits) or strip them via redirects.
  const [reloadCounter, setReloadCounter] = useState(0);
  const frameKey = `${url}#${refreshNonce}:${reloadCounter}`;
  const pageAssetsRef = useHostedPageAssets(watchWorkspaceId ?? null, watchPage, watchFolder, frameKey);
  const [loadedFrameKey, setLoadedFrameKey] = useState<string | null>(null);
  const loading = loadedFrameKey !== frameKey;
  const browserLoginStatusUrl = browserLogin ? browserLoginEndpointUrl(url, "status") : null;
  const initialBrowserViewOnly = browserLoginStartsViewOnly(url);
  const [browserControlState, setBrowserControlState] = useState<BrowserControlState>(() => ({
    url,
    viewOnly: initialBrowserViewOnly,
    canRequestControl: initialBrowserViewOnly,
    controlRequested: false,
  }));
  const currentBrowserControlState =
    browserControlState.url === url
      ? browserControlState
      : {
          url,
          viewOnly: initialBrowserViewOnly,
          canRequestControl: initialBrowserViewOnly,
          controlRequested: false,
        };
  const browserViewOnly = currentBrowserControlState.viewOnly;
  const handBackUrl =
    browserLoginStatusUrl && !browserViewOnly ? browserLoginEndpointUrl(url, "hand-back") : null;
  const requestControlUrl =
    browserLoginStatusUrl && browserViewOnly
      ? browserLoginEndpointUrl(url, "request-control")
      : null;
  const browserFrameOrigin = browserLoginStatusUrl ? browserLoginOrigin(url) : null;
  const videoPlayer = isVideoPlayerUrl(url);
  // Paste INTO the remote browser is input, so it needs control. Copy OUT does
  // not: watching already shows the text (#640).
  const clipboardPasteOrigin = handBackUrl ? browserFrameOrigin : null;
  const [handingBack, setHandingBack] = useState(false);
  const [handBackError, setHandBackError] = useState<string | null>(null);
  const [requestingControl, setRequestingControl] = useState(false);
  const [controlRequestError, setControlRequestError] = useState<string | null>(null);
  const [controlCueNonce, setControlCueNonce] = useState(0);
  const [clipboardBusy, setClipboardBusy] = useState<"copy" | "paste" | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [remoteClipboardText, setRemoteClipboardText] = useState<string | null>(null);
  const [browserDownloads, setBrowserDownloads] = useState<BrowserLoginDownload[]>([]);
  const clipboardNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const parentCopyRequestedRef = useRef(false);
  const fileEventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const browserViewOnlyRef = useRef(initialBrowserViewOnly);
  const browserTransitionRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleRefresh = useCallback(() => {
    setReloadCounter((c) => c + 1);
  }, []);

  const showClipboardNotice = useCallback((notice: string) => {
    if (clipboardNoticeTimerRef.current) clearTimeout(clipboardNoticeTimerRef.current);
    setClipboardNotice(notice);
    clipboardNoticeTimerRef.current = setTimeout(() => {
      clipboardNoticeTimerRef.current = null;
      setClipboardNotice(null);
    }, 2_500);
  }, []);

  const postClipboardMessage = useCallback(
    (message: { action: "paste" | "sync" | "copy"; text?: string }) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || !browserFrameOrigin) {
        throw new Error("The browser window is not ready");
      }
      frameWindow.postMessage(
        { channel: BROWSER_CLIPBOARD_CHANNEL, ...message },
        browserFrameOrigin,
      );
    },
    [browserFrameOrigin],
  );

  const postBrowserControlMessage = useCallback(
    (action: "refresh-control" | "view-only") => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || !browserFrameOrigin) return;
      frameWindow.postMessage({ channel: BROWSER_CLIPBOARD_CHANNEL, action }, browserFrameOrigin);
    },
    [browserFrameOrigin],
  );

  const handleIframeLoad = useCallback(() => {
    setLoadedFrameKey(frameKey);
    if (browserFrameOrigin) {
      setRemoteClipboardText(null);
      postClipboardMessage({ action: "sync" });
    }
    // A host_site mount that has been unmounted/expired serves a text/plain
    // 404 "file not found" page (plugin/src/tools/host-site.ts). This happens
    // e.g. when the picker mount is torn down but the pane still points at it,
    // or a live-reload refresh fires against a dead mount. Leaving the operator
    // staring at that error is worse than nothing -- detect it and close the
    // pane. Same-origin __files__ mounts are readable; the agent's next
    // preview_url for the real mount reopens the pane. Cross-origin external
    // previews throw on contentDocument access and are left untouched.
    try {
      const doc = iframeRef.current?.contentDocument;
      if (doc && doc.contentType === "text/plain") {
        const text = (doc.body?.textContent ?? "").trim();
        if (/^file not found/i.test(text)) {
          onClose?.();
        }
      } else if (doc) {
        // Same-origin (host_site) previews of agent-written HTML. iOS Safari
        // lays out a page that has NO <meta viewport> at ~980px CSS width, so it
        // overflows the narrow preview pane and the operator can pan it
        // left/right (the "wobble"; doesn't happen on desktop, which renders the
        // iframe at its real width). Inject a device-width viewport so the page
        // lays out at the pane width -- but only if the page didn't set its own.
        if (doc.head && !doc.querySelector('meta[name="viewport"]')) {
          const meta = doc.createElement("meta");
          meta.setAttribute("name", "viewport");
          meta.setAttribute("content", "width=device-width, initial-scale=1");
          doc.head.appendChild(meta);
        }
        // Belt-and-braces: suppress any residual horizontal scroll on the page.
        if (doc.documentElement) doc.documentElement.style.overflowX = "hidden";
        if (doc.body) doc.body.style.overflowX = "hidden";
      }
      // Cross-origin frames throw on contentDocument access (caught below) and
      // keep their native viewport/scrolling -- we can't style another origin.
    } catch {
      /* cross-origin frame -- cannot inspect, nothing to do */
    }
  }, [browserFrameOrigin, frameKey, onClose, postClipboardMessage]);

  const handlePasteIntoBrowser = useCallback(async () => {
    if (clipboardBusy) return;
    if (!clipboardPasteOrigin) {
      showClipboardNotice(PASTE_NEEDS_CONTROL_NOTICE);
      return;
    }
    setClipboardBusy("paste");
    try {
      let text: string | null = null;
      try {
        if (!navigator.clipboard?.readText) throw new Error("Clipboard read is unavailable");
        text = await navigator.clipboard.readText();
      } catch {
        text = window.prompt("Paste the text to send into the remote browser:");
      }
      if (text === null) return;
      postClipboardMessage({ action: "paste", text });
    } catch (error) {
      showClipboardNotice(error instanceof Error ? error.message : "Paste failed");
    } finally {
      setClipboardBusy(null);
    }
  }, [clipboardBusy, clipboardPasteOrigin, postClipboardMessage, showClipboardNotice]);

  const handleCopyFromBrowser = useCallback(async () => {
    if (clipboardBusy) return;
    if (!browserFrameOrigin) {
      showClipboardNotice(COPY_NEEDS_CONTROL_NOTICE);
      return;
    }
    if (remoteClipboardText === null || remoteClipboardText.length === 0) {
      postClipboardMessage({ action: "sync" });
      showClipboardNotice(EMPTY_REMOTE_CLIPBOARD_NOTICE);
      return;
    }
    setClipboardBusy("copy");
    try {
      await writeSystemClipboard(remoteClipboardText);
      showClipboardNotice("Copied");
    } catch (error) {
      showClipboardNotice(error instanceof Error ? error.message : "Copy failed");
    } finally {
      setClipboardBusy(null);
    }
  }, [
    browserFrameOrigin,
    clipboardBusy,
    postClipboardMessage,
    remoteClipboardText,
    showClipboardNotice,
  ]);

  const handleHandBack = useCallback(async () => {
    if (!handBackUrl || handingBack) return;
    postBrowserControlMessage("view-only");
    setHandingBack(true);
    setHandBackError(null);
    try {
      const response = await fetch(handBackUrl, {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(detail || `Hand-back failed (${response.status})`);
      }
      browserTransitionRef.current += 1;
      browserViewOnlyRef.current = true;
      setBrowserControlState({
        url,
        viewOnly: true,
        canRequestControl: true,
        controlRequested: false,
      });
      setHandingBack(false);
    } catch (error) {
      postBrowserControlMessage("refresh-control");
      setHandBackError(error instanceof Error ? error.message : "Hand-back failed");
      setHandingBack(false);
    }
  }, [handBackUrl, handingBack, postBrowserControlMessage, url]);

  const handleRequestControl = useCallback(async () => {
    if (!requestControlUrl || requestingControl || currentBrowserControlState.controlRequested) {
      return;
    }
    setRequestingControl(true);
    setControlRequestError(null);
    try {
      const response = await fetch(requestControlUrl, {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as { error?: unknown } | null;
        const detail =
          typeof payload?.error === "string"
            ? payload.error
            : `Control request failed (${response.status})`;
        throw new Error(detail);
      }
      setBrowserControlState((current) => ({
        ...(current.url === url
          ? current
          : {
              url,
              viewOnly: true,
              canRequestControl: true,
              controlRequested: false,
            }),
        controlRequested: true,
      }));
    } catch (error) {
      setControlRequestError(error instanceof Error ? error.message : "Control request failed");
    } finally {
      setRequestingControl(false);
    }
  }, [currentBrowserControlState.controlRequested, requestControlUrl, requestingControl, url]);

  // Live-reload: when the operator is previewing a workspace-backed URL
  // (typically a host_site mount), debounce file-change events for that
  // workspace and remount the iframe so the operator sees agent edits
  // without manual refresh. Mirrors FilePreviewPane's pattern, scoped to
  // the specific workspace passed in via the open-preview action.
  const handleFileEvent = useCallback(
    (event: { type: string; workspaceId?: string; payload?: Record<string, unknown> }) => {
      if (!watchWorkspaceId) return;
      if (event.type !== "workspace.files.updated") return;
      if (event.workspaceId !== watchWorkspaceId) return;
      if (!shouldReloadHostedPage(event.payload, watchPage, pageAssetsRef.current)) return;
      if (fileEventTimerRef.current) clearTimeout(fileEventTimerRef.current);
      fileEventTimerRef.current = setTimeout(() => {
        fileEventTimerRef.current = null;
        handleRefresh();
      }, FILE_EVENT_DEBOUNCE_MS);
    },
    [watchWorkspaceId, watchPage, pageAssetsRef, handleRefresh],
  );

  useOrchestrationEvents(handleFileEvent);

  useEffect(() => {
    setBrowserDownloads([]);
    browserViewOnlyRef.current = initialBrowserViewOnly;
    browserTransitionRef.current += 1;
    setBrowserControlState({
      url,
      viewOnly: initialBrowserViewOnly,
      canRequestControl: initialBrowserViewOnly,
      controlRequested: false,
    });
    setHandingBack(false);
    setHandBackError(null);
    setRequestingControl(false);
    setControlRequestError(null);
    if (!browserLoginStatusUrl) return;
    let cancelled = false;
    let pollTimer: number | null = null;
    let requestController: AbortController | null = null;

    const checkStatus = async () => {
      const transition = browserTransitionRef.current;
      const controller = new AbortController();
      requestController = controller;
      const timeout = window.setTimeout(() => controller.abort(), BROWSER_LOGIN_STATUS_TIMEOUT_MS);
      try {
        const response = await fetch(browserLoginStatusUrl, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!cancelled && response.status === 410) {
          // The browser session behind this view has ended. Say so, or the tab that closes itself a moment after a
          // click reads as a link that does nothing (the 2026-10-13 report).
          toast.info("That browser session has ended, so its tab was closed. Ask the agent to open a new one.");
          onCloseRef.current?.();
          return;
        }
        if (!cancelled && response.status === 200) {
          const payload = (await response.json().catch(() => null)) as {
            viewOnly?: unknown;
            canRequestControl?: unknown;
            controlRequested?: unknown;
            downloads?: unknown;
          } | null;
          if (!cancelled && transition === browserTransitionRef.current) {
            const nextViewOnly =
              typeof payload?.viewOnly === "boolean"
                ? payload.viewOnly
                : browserViewOnlyRef.current;
            const viewOnlyChanged = browserViewOnlyRef.current !== nextViewOnly;
            browserViewOnlyRef.current = nextViewOnly;
            setBrowserControlState({
              url,
              viewOnly: nextViewOnly,
              canRequestControl:
                typeof payload?.canRequestControl === "boolean" ? payload.canRequestControl : false,
              controlRequested:
                typeof payload?.controlRequested === "boolean" ? payload.controlRequested : false,
            });
            if (viewOnlyChanged) {
              postBrowserControlMessage(nextViewOnly ? "view-only" : "refresh-control");
            }
            const downloads = parseBrowserLoginDownloads(payload?.downloads, browserLoginStatusUrl);
            setBrowserDownloads(downloads);
          }
        }
      } catch {
        // Temporary runtime and network failures are not proof that this session ended.
      } finally {
        window.clearTimeout(timeout);
        if (requestController === controller) requestController = null;
      }
      if (!cancelled) {
        pollTimer = window.setTimeout(checkStatus, BROWSER_LOGIN_STATUS_POLL_MS);
      }
    };

    void checkStatus();
    return () => {
      cancelled = true;
      if (pollTimer) window.clearTimeout(pollTimer);
      requestController?.abort();
    };
  }, [browserLoginStatusUrl, initialBrowserViewOnly, postBrowserControlMessage, url]);

  useEffect(() => {
    return () => {
      if (fileEventTimerRef.current) clearTimeout(fileEventTimerRef.current);
      if (clipboardNoticeTimerRef.current) clearTimeout(clipboardNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!browserFrameOrigin) return;
    const handleClipboardMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.origin !== browserFrameOrigin) return;
      const message = event.data as {
        channel?: unknown;
        action?: unknown;
        text?: unknown;
        intent?: unknown;
      } | null;
      if (!message || message.channel !== BROWSER_CLIPBOARD_CHANNEL) return;
      if (message.action === "control-cue") {
        setControlCueNonce((nonce) => nonce + 1);
      } else if (message.action === "remote-text" && typeof message.text === "string") {
        setRemoteClipboardText(message.text);
      } else if (message.action === "copied") {
        showClipboardNotice("Copied");
      } else if (message.action === "pasted") {
        showClipboardNotice("Pasted");
      } else if (message.action === "paste-unavailable") {
        showClipboardNotice("Use the Paste button for this browser");
      } else if (message.action === "clipboard-needs-control") {
        showClipboardNotice(
          message.intent === "paste" ? PASTE_NEEDS_CONTROL_NOTICE : COPY_NEEDS_CONTROL_NOTICE,
        );
      } else if (message.action === "clipboard-blocked") {
        showClipboardNotice(CLIPBOARD_BLOCKED_NOTICE);
      } else if (message.action === "copy-result") {
        if (!parentCopyRequestedRef.current) return;
        parentCopyRequestedRef.current = false;
        const text = typeof message.text === "string" ? message.text : "";
        if (!text) {
          showClipboardNotice(EMPTY_REMOTE_CLIPBOARD_NOTICE);
          return;
        }
        setRemoteClipboardText(text);
        void writeSystemClipboard(text).then(
          () => showClipboardNotice("Copied"),
          () => showClipboardNotice(CLIPBOARD_BLOCKED_NOTICE),
        );
      }
    };
    window.addEventListener("message", handleClipboardMessage);
    return () => window.removeEventListener("message", handleClipboardMessage);
  }, [browserFrameOrigin, showClipboardNotice]);

  useEffect(() => {
    if (!active || !browserFrameOrigin || block || !browserViewOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.code !== "KeyC" || (!event.ctrlKey && !event.metaKey)) return;
      // Never take over a copy of something selected on this page.
      if ((window.getSelection?.()?.toString() ?? "") !== "") return;
      parentCopyRequestedRef.current = true;
      try {
        postClipboardMessage({ action: "copy" });
      } catch {
        parentCopyRequestedRef.current = false;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, block, browserFrameOrigin, browserViewOnly, postClipboardMessage]);

  // Draggable controls (same pattern as FilePreviewPane)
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
      // Only initiate a drag when the pointerdown lands on the pill background
      // -- NOT on a button. Without this guard, setPointerCapture below routes
      // the subsequent click to the pill (not the button), so the refresh and
      // close buttons never fire. Same fix FilePreviewPane already had.
      if ((e.target as HTMLElement).closest("button")) return;
      const el = controlsRef.current;
      if (!el) return;
      el.setPointerCapture(e.pointerId);
      dragState.current = {
        startX: e.clientX,
        startY: e.clientY,
        startRight: pillPos.right,
        startBottom: pillPos.bottom,
        currentRight: pillPos.right,
        currentBottom: pillPos.bottom,
      };
    },
    [pillPos.bottom, pillPos.right],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const drag = dragState.current;
      const controls = controlsRef.current;
      const parent = controls?.parentElement;
      if (!drag || !controls || !parent) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      const maxRight = Math.max(4, parent.clientWidth - controls.offsetWidth - 4);
      const maxBottom = Math.max(4, parent.clientHeight - controls.offsetHeight - 4);
      drag.currentRight = Math.max(4, Math.min(maxRight, drag.startRight - dx));
      drag.currentBottom = Math.max(4, Math.min(maxBottom, drag.startBottom - dy));
      controls.style.right = `${drag.currentRight}px`;
      controls.style.bottom = `${drag.currentBottom}px`;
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

  const isMobile = useIsMobile();
  // Inside the panels host the controls go on the band (private-repo/1p/plans/panels/ B5); elsewhere the pill floats as before.
  const bandSlot = usePanelControlsSlot();
  const inBand = bandSlot !== undefined;

  // The browser and page controls, drawn on the band in a tab and on the floating pill elsewhere.
  const controlButtons = (buttonClass: string) => (
    <>
      {browserLoginStatusUrl && browserDownloads.length > 0 && !block ? (
        <BrowserDownloadsMenu downloads={browserDownloads} />
      ) : null}
      {browserLoginStatusUrl && browserViewOnly && !block ? (
        <>
          <span className="inline-flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
            <Eye className="h-4 w-4" aria-hidden="true" />
            View only
          </span>
          <button
            type="button"
            onClick={() => void handleRequestControl()}
            disabled={
              requestingControl ||
              currentBrowserControlState.controlRequested ||
              !currentBrowserControlState.canRequestControl
            }
            className="inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full [corner-shape:round] bg-primary px-3 text-xs font-semibold text-primary-foreground transition-[background-color,transform] hover:bg-primary/90 active:scale-[0.98] disabled:cursor-pointer disabled:opacity-60"
            title={
              controlRequestError ??
              (!currentBrowserControlState.canRequestControl
                ? "Ask the agent to reopen this browser preview"
                : currentBrowserControlState.controlRequested
                  ? "Waiting for the agent to enable control"
                  : "Ask the agent to give you mouse and keyboard control")
            }
            aria-label="Take control of browser"
          >
            {requestingControl || currentBrowserControlState.controlRequested ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <MousePointer2 className="h-4 w-4" aria-hidden="true" />
            )}
            <span>
              {currentBrowserControlState.controlRequested ? "Requested" : "Take control"}
            </span>
          </button>
          {controlRequestError ? (
            <span className="max-w-48 px-1 text-xs text-destructive" role="status">
              {controlRequestError}
            </span>
          ) : null}
        </>
      ) : null}
      {browserLoginStatusUrl && !block ? (
        <button
          type="button"
          onClick={() => void handleCopyFromBrowser()}
          disabled={loading || clipboardBusy !== null}
          className={`${buttonClass} disabled:cursor-wait disabled:opacity-50`}
          title="Copy text from the remote browser"
          aria-label="Copy from browser"
        >
          {clipboardBusy === "copy" ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <ClipboardCopy className="h-4 w-4" aria-hidden="true" />
          )}
        </button>
      ) : null}
      {browserLoginStatusUrl && !block && clipboardNotice ? (
        <span className="px-1 text-xs text-muted-foreground" aria-live="polite">
          {clipboardNotice}
        </span>
      ) : null}
      {handBackUrl && !block && (
        <>
          <button
            type="button"
            onClick={() => void handlePasteIntoBrowser()}
            disabled={loading || clipboardBusy !== null}
            className={`${buttonClass} disabled:cursor-wait disabled:opacity-50`}
            title="Paste clipboard text into the remote browser"
            aria-label="Paste into browser"
          >
            {clipboardBusy === "paste" ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={() => void handleHandBack()}
            disabled={handingBack}
            className="inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-full [corner-shape:round] bg-red-600 px-3 text-xs font-medium text-white transition-colors hover:bg-red-500 disabled:cursor-wait disabled:opacity-60"
            title={handBackError ?? "Tell the agent this browser step is done"}
            aria-label="Tell agent browser step is done"
          >
            {handingBack ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Bot className="h-4 w-4" aria-hidden="true" />
            )}
            <span>Hand back</span>
          </button>
        </>
      )}
      {!block && (
        <button
          type="button"
          onClick={handleRefresh}
          className={buttonClass}
          title="Refresh"
          aria-label="Refresh preview"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </>
  );

  return (
    <div className="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card">
      {inBand ? (
        <PanelBandControls slot={bandSlot}>
          {/* A press on the view-only screen bounces the controls, as it bounced the floating pill: the way to
              Take control is right here (the operator's indicator, kept on the band). Re-keyed to replay. */}
          <div
            key={`browser-band-controls-${controlCueNonce}`}
            data-testid="preview-controls"
            className={`flex items-center gap-1 ${
              controlCueNonce > 0 ? "animate-in zoom-in-95 duration-200 motion-reduce:animate-none" : ""
            }`}
          >
            {controlButtons(PANEL_BAND_BUTTON)}
          </div>
        </PanelBandControls>
      ) : null}
      {/* Floating glass controls. Hidden on mobile -- there the chat/preview
          tab bar carries an inline refresh and the tab itself is the way back,
          so the floating pill is just clutter. */}
      {!inBand && !isMobile && (
        <div
          key={`browser-preview-controls-${controlCueNonce}`}
          data-testid="preview-controls"
          ref={controlsRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          className={`absolute z-20 ${PREVIEW_CONTROLS_SURFACE} ${
            controlCueNonce > 0
              ? "animate-in zoom-in-95 duration-200 motion-reduce:animate-none"
              : ""
          }`}
          style={{ bottom: pillPos.bottom, right: pillPos.right }}
        >
          <GripVertical className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          {controlButtons(PREVIEW_CONTROL_BUTTON)}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className={PREVIEW_CONTROL_BUTTON}
              title="Close preview"
              aria-label="Close preview"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {!inBand && isMobile && browserLoginStatusUrl && browserDownloads.length > 0 && !block ? (
        <div className="shell-float absolute right-2 top-2 z-20 flex items-center px-0.5">
          <BrowserDownloadsMenu downloads={browserDownloads} />
        </div>
      ) : null}

      {block ? (
        <BlockedCard url={url} block={block} />
      ) : (
        <>
          {loading && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-card/80">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          )}

          <iframe
            key={frameKey}
            ref={iframeRef}
            src={url}
            onLoad={handleIframeLoad}
            className="flex-1 min-h-0 w-full border-0"
            sandbox={`allow-scripts allow-same-origin allow-forms allow-popups${
              browserLoginStatusUrl ? " allow-downloads" : ""
            }`}
            allow={
              browserFrameOrigin
                ? "clipboard-read; clipboard-write"
                : videoPlayer
                  ? "autoplay; encrypted-media; fullscreen; picture-in-picture"
                  : undefined
            }
            // The site sends no Referer (Referrer-Policy: no-referrer). A video player needs one, or YouTube's answers
            // Error 153 (operator, 2026-10-13), so a player's frame sends this site's origin and nothing more; every
            // other page keeps the site's policy.
            referrerPolicy={videoPlayer ? "strict-origin-when-cross-origin" : undefined}
            allowFullScreen={videoPlayer || undefined}
            title="URL Preview"
          />
          {!isMobile && browserLoginStatusUrl && browserViewOnly ? (
            <div
              data-testid="view-only-browser-shield"
              className="absolute inset-0 z-[15] cursor-not-allowed"
              title="View only. Use Take control to interact with this browser."
              aria-hidden="true"
              onPointerDown={() => setControlCueNonce((nonce) => nonce + 1)}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function BlockedCard({ url, block }: { url: string; block: { reason: string; header?: string } }) {
  const reasonText =
    block.reason === "x-frame-options"
      ? "This site sets X-Frame-Options to refuse iframe embedding."
      : block.reason === "csp-frame-ancestors"
        ? "This site's Content-Security-Policy frame-ancestors directive refuses iframe embedding."
        : "This site's response headers block iframe embedding.";

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-4 p-8 text-center">
      <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--tone-warning-fg))]">
        <ShieldAlert className="h-6 w-6" />
      </div>
      <div className="max-w-md space-y-2">
        <h3 className="text-base font-medium text-foreground">Preview blocked by the site</h3>
        <p className="text-sm text-muted-foreground">{reasonText}</p>
        <p className="break-all text-xs text-muted-foreground/80">{url}</p>
        {block.header && (
          <p className="break-all font-mono text-[11px] text-muted-foreground/60">{block.header}</p>
        )}
      </div>
      <a
        href={url}
        target="_blank"
        rel="noreferrer noopener"
        className="inline-flex items-center gap-2 rounded-xl border border-border bg-background px-3 py-1.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        Open in new tab
      </a>
    </div>
  );
}
