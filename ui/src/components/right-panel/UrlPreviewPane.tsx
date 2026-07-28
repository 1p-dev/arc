import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  ClipboardCopy,
  ClipboardPaste,
  Download,
  ExternalLink,
  GripVertical,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePillPosition, savePillPos } from "./preview-pill-position";
import { shouldReloadWorkspacePreview } from "./preview-utils";

const FILE_EVENT_DEBOUNCE_MS = 300;
const BROWSER_LOGIN_STATUS_POLL_MS = 2_000;
const BROWSER_LOGIN_STATUS_TIMEOUT_MS = 5_000;
const BROWSER_LOGIN_PATH_PATTERN = /^(.*\/v1\/browser-login\/[A-Za-z0-9_-]+)\/(?:.*)?$/;
const BROWSER_CLIPBOARD_CHANNEL = "easy.browser.clipboard.v1";
const AUTO_SAVED_BROWSER_DOWNLOAD_LIMIT = 100;
const automaticallySavedBrowserDownloads = new Set<string>();

type BrowserLoginDownload = {
  name: string;
  size: number;
  modifiedAt: string;
  url: string;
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

function saveBrowserDownloadToThisDevice(download: BrowserLoginDownload): void {
  const key = `${download.url}\u0000${download.modifiedAt}`;
  if (automaticallySavedBrowserDownloads.has(key)) return;
  automaticallySavedBrowserDownloads.add(key);
  if (automaticallySavedBrowserDownloads.size > AUTO_SAVED_BROWSER_DOWNLOAD_LIMIT) {
    const oldest = automaticallySavedBrowserDownloads.values().next().value;
    if (oldest) automaticallySavedBrowserDownloads.delete(oldest);
  }

  const link = document.createElement("a");
  link.href = download.url;
  link.download = download.name;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function BrowserDownloadsMenu({ downloads }: { downloads: BrowserLoginDownload[] }) {
  const label = `${downloads.length} downloaded file${downloads.length === 1 ? "" : "s"}`;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex h-7 items-center justify-center gap-1 rounded-full px-2 text-xs font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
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
          <div className="text-xs text-muted-foreground">
            New files save automatically. Click one to save it again.
          </div>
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

function browserLoginEndpointUrl(url: string, endpoint: "hand-back" | "status"): string | null {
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

function browserLoginHandBackUrl(url: string): string | null {
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.searchParams.get("mode") === "observe") return null;
    return browserLoginEndpointUrl(url, "hand-back");
  } catch {
    return null;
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
  onClose: () => void;
  refreshNonce?: number;
  /**
   * Set when the gateway's pre-check detected that the target site blocks
   * iframe embedding (X-Frame-Options or a restrictive CSP frame-ancestors).
   * When present, the pane skips the iframe and renders a fallback card
   * instead of letting the browser fail silently.
   */
  block?: { reason: string; header?: string } | null;
  /**
   * Optional workspace to watch for `workspace.files.updated` events while
   * this URL is displayed. When set, every file change in that workspace
   * (debounced) bumps the iframe's reload key so the operator sees agent
   * edits without manually refreshing. Used for host_site mounts where the
   * URL is backed by a workspace dir. Null = no live-reload (arbitrary
   * external URLs).
   */
  watchWorkspaceId?: string | null;
}

export default function UrlPreviewPane({
  url,
  onClose,
  refreshNonce = 0,
  block,
  watchWorkspaceId,
}: UrlPreviewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Bumping this remounts the iframe element so the browser actually re-fetches.
  // A query-param cache-buster on src isn't reliable: many sites ignore unknown
  // params (HTTP cache short-circuits) or strip them via redirects.
  const [reloadCounter, setReloadCounter] = useState(0);
  const frameKey = `${url}#${refreshNonce}:${reloadCounter}`;
  const [loadedFrameKey, setLoadedFrameKey] = useState<string | null>(null);
  const loading = loadedFrameKey !== frameKey;
  const handBackUrl = browserLoginHandBackUrl(url);
  const browserLoginStatusUrl = browserLoginEndpointUrl(url, "status");
  const clipboardTargetOrigin = handBackUrl ? browserLoginOrigin(url) : null;
  const [handingBack, setHandingBack] = useState(false);
  const [handBackError, setHandBackError] = useState<string | null>(null);
  const [clipboardBusy, setClipboardBusy] = useState<"copy" | "paste" | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [remoteClipboardText, setRemoteClipboardText] = useState<string | null>(null);
  const [browserDownloads, setBrowserDownloads] = useState<BrowserLoginDownload[]>([]);
  const clipboardNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileEventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
    (message: { action: "paste" | "sync"; text?: string }) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || !clipboardTargetOrigin) {
        throw new Error("The browser window is not ready");
      }
      frameWindow.postMessage(
        { channel: BROWSER_CLIPBOARD_CHANNEL, ...message },
        clipboardTargetOrigin,
      );
    },
    [clipboardTargetOrigin],
  );

  const handleIframeLoad = useCallback(() => {
    setLoadedFrameKey(frameKey);
    if (clipboardTargetOrigin) {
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
          onClose();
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
  }, [clipboardTargetOrigin, frameKey, onClose, postClipboardMessage]);

  const handlePasteIntoBrowser = useCallback(async () => {
    if (!clipboardTargetOrigin || clipboardBusy) return;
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
      showClipboardNotice("Pasted");
    } catch (error) {
      showClipboardNotice(error instanceof Error ? error.message : "Paste failed");
    } finally {
      setClipboardBusy(null);
    }
  }, [clipboardBusy, clipboardTargetOrigin, postClipboardMessage, showClipboardNotice]);

  const handleCopyFromBrowser = useCallback(async () => {
    if (!clipboardTargetOrigin || clipboardBusy) return;
    if (remoteClipboardText === null || remoteClipboardText.length === 0) {
      postClipboardMessage({ action: "sync" });
      showClipboardNotice("Copy text in the remote browser first");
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
    clipboardBusy,
    clipboardTargetOrigin,
    postClipboardMessage,
    remoteClipboardText,
    showClipboardNotice,
  ]);

  const handleHandBack = useCallback(async () => {
    if (!handBackUrl || handingBack) return;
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
      onClose();
    } catch (error) {
      setHandBackError(error instanceof Error ? error.message : "Hand-back failed");
      setHandingBack(false);
    }
  }, [handBackUrl, handingBack, onClose]);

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
      if (!shouldReloadWorkspacePreview(event.payload)) return;
      if (fileEventTimerRef.current) clearTimeout(fileEventTimerRef.current);
      fileEventTimerRef.current = setTimeout(() => {
        fileEventTimerRef.current = null;
        handleRefresh();
      }, FILE_EVENT_DEBOUNCE_MS);
    },
    [watchWorkspaceId, handleRefresh],
  );

  useOrchestrationEvents(handleFileEvent);

  useEffect(() => {
    setBrowserDownloads([]);
    if (!browserLoginStatusUrl) return;
    let cancelled = false;
    let pollTimer: number | null = null;
    let requestController: AbortController | null = null;

    const checkStatus = async () => {
      const controller = new AbortController();
      requestController = controller;
      const timeout = window.setTimeout(
        () => controller.abort(),
        BROWSER_LOGIN_STATUS_TIMEOUT_MS,
      );
      try {
        const response = await fetch(browserLoginStatusUrl, {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        if (!cancelled && response.status === 410) {
          onCloseRef.current();
          return;
        }
        if (!cancelled && response.status === 200) {
          const payload = (await response.json().catch(() => null)) as {
            downloads?: unknown;
          } | null;
          if (!cancelled) {
            const downloads = parseBrowserLoginDownloads(
              payload?.downloads,
              browserLoginStatusUrl,
            );
            setBrowserDownloads(downloads);
            for (const download of downloads) {
              saveBrowserDownloadToThisDevice(download);
            }
          }
        }
      } catch {
        // Temporary gateway and network failures are not proof that this session ended.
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
  }, [browserLoginStatusUrl]);

  useEffect(() => {
    return () => {
      if (fileEventTimerRef.current) clearTimeout(fileEventTimerRef.current);
      if (clipboardNoticeTimerRef.current) clearTimeout(clipboardNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!clipboardTargetOrigin) return;
    const handleClipboardMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (event.origin !== clipboardTargetOrigin) return;
      const message = event.data as { channel?: unknown; action?: unknown; text?: unknown } | null;
      if (!message || message.channel !== BROWSER_CLIPBOARD_CHANNEL) return;
      if (message.action === "remote-text" && typeof message.text === "string") {
        setRemoteClipboardText(message.text);
      } else if (message.action === "copied") {
        showClipboardNotice("Copied");
      } else if (message.action === "pasted") {
        showClipboardNotice("Pasted");
      } else if (message.action === "paste-unavailable") {
        showClipboardNotice("Use the Paste button for this browser");
      }
    };
    window.addEventListener("message", handleClipboardMessage);
    return () => window.removeEventListener("message", handleClipboardMessage);
  }, [clipboardTargetOrigin, showClipboardNotice]);

  // Draggable controls (same pattern as FilePreviewPane)
  const controlsRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{ startX: number; startY: number; startRight: number; startTop: number } | null>(null);
  const [pillPos, setPillPos] = usePillPosition();

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    // Only initiate a drag when the pointerdown lands on the pill background
    // -- NOT on a button. Without this guard, setPointerCapture below routes
    // the subsequent click to the pill (not the button), so the refresh and
    // close buttons never fire. Same fix FilePreviewPane already had.
    if ((e.target as HTMLElement).closest("button")) return;
    const el = controlsRef.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);
    dragState.current = { startX: e.clientX, startY: e.clientY, startRight: pillPos.right, startTop: pillPos.top };
  }, [pillPos.right, pillPos.top]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragState.current) return;
    const dx = e.clientX - dragState.current.startX;
    const dy = e.clientY - dragState.current.startY;
    setPillPos({
      right: Math.max(4, dragState.current.startRight - dx),
      top: Math.max(4, dragState.current.startTop + dy),
    });
  }, [setPillPos]);

  const onPointerUp = useCallback(() => {
    dragState.current = null;
    // Persist the final position once (not on every pointermove).
    setPillPos((p) => {
      savePillPos(p);
      return p;
    });
  }, [setPillPos]);

  const isMobile = useIsMobile();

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
          {browserLoginStatusUrl && browserDownloads.length > 0 && !block ? (
            <BrowserDownloadsMenu downloads={browserDownloads} />
          ) : null}
          {handBackUrl && !block && (
            <>
              <button
                type="button"
                onClick={() => void handlePasteIntoBrowser()}
                disabled={loading || clipboardBusy !== null}
                className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-wait disabled:opacity-50"
                title="Paste clipboard text into the remote browser"
                aria-label="Paste into browser"
              >
                {clipboardBusy === "paste" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ClipboardPaste className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void handleCopyFromBrowser()}
                disabled={loading || clipboardBusy !== null}
                className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-wait disabled:opacity-50"
                title="Copy text from the remote browser"
                aria-label="Copy from browser"
              >
                {clipboardBusy === "copy" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ClipboardCopy className="h-3.5 w-3.5" />
                )}
              </button>
              {clipboardNotice ? (
                <span className="px-1 text-xs text-white/75" aria-live="polite">
                  {clipboardNotice}
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void handleHandBack()}
                disabled={handingBack}
                className="inline-flex h-7 items-center justify-center gap-1.5 rounded-full px-2 text-xs font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-wait disabled:opacity-60"
                title={handBackError ?? "Tell the agent this browser step is done"}
                aria-label="Tell agent browser step is done"
              >
                {handingBack ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Bot className="h-3.5 w-3.5" />
                )}
                <span>Hand back</span>
              </button>
            </>
          )}
          {!block && (
            <button
              type="button"
              onClick={handleRefresh}
              className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
              title="Refresh"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
            title="Close preview"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {isMobile && browserLoginStatusUrl && browserDownloads.length > 0 && !block ? (
        <div className="absolute right-2 top-2 z-20 rounded-full border border-white/10 bg-gray-900/80 px-1 py-0.5 shadow-sm backdrop-blur-md">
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
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
            allow={clipboardTargetOrigin ? "clipboard-read; clipboard-write" : undefined}
            title="URL Preview"
          />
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
      <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-[hsl(var(--status-warn)/0.12)] text-[hsl(var(--status-warn))]">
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
