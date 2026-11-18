// Markdown rendering: link/media transforms, code blocks, inline images and
// workspace media, plus the memoised MarkdownText component.

import { Children, isValidElement, memo, useContext, useEffect, useMemo, useState, type ComponentPropsWithoutRef, type HTMLAttributes, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Element as HastElement } from "hast";
import { Check, Copy, ImageIcon, ImageOff, MapPin, PanelRightOpen, type LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import { usePresentation } from "@/contexts/PresentationContext";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import mime from "mime";
import { useGateway } from "@/gateway/hooks";
import FileViewer from "@/components/workspace/FileViewer";
import {
  cancelPendingAudioPlayback,
  CompactAudio,
  getOrCreatePersistentAudio,
  playAudioWithOutputPrime,
} from "@/components/chat/AudioMessagePart";
import { bumpRender } from "@/lib/render-debug";
import { MessageCallbacksContext } from "./contexts";
import { useCopiedPopup } from "./copied-popup";
import {
  AGENT_AUDIO_AUTOPLAY_GROUP,
  ChatAudioPlaybackEventsContext,
  ChatAudioAutoplayTargetsContext,
} from "@/lib/chat-audio-autoplay";
import {
  parseWorkspaceHref,
  repairLegacyWorkspaceLinks,
  WORKSPACE_LINK_PREFIX,
  type WorkspaceOpenTarget,
} from "@/lib/workspace-link";
import { workspaceLinkIcon, workspaceLinkRoute } from "@/lib/workspace-link-kind";
import { isHostedSitePath, sitePathOf, workspaceFileTargetOf } from "@/lib/site-link";
import { chatEmbedSandbox } from "@/lib/chat-embed-sandbox";

const mediaSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "video",
    "audio",
    "source",
    "iframe",
    "figure",
    "figcaption",
  ],
  attributes: {
    ...defaultSchema.attributes,
    video: ["controls", "src", "width", "height", "style", "preload", "poster", "playsinline", "muted", "loop", "autoplay"],
    audio: ["controls", "src", "preload", "loop", "muted", "data*"],
    source: ["src", "type"],
    iframe: ["src", "width", "height", "style", "sandbox", "allow", "loading", "title"],
  },
  protocols: {
    ...defaultSchema.protocols,
    // Allow workspace:// and preview-url:// alongside defaults for
    // links and media. A protocol missing here has its href stripped, and the
    // link renders as plain text with nothing to click (#645).
    href: [
      ...(defaultSchema.protocols?.href ?? []),
      "workspace",
      "preview-url",
      "player-one-chat-location",
    ],
    src: ["http", "https", "workspace"],
  },
};

/** Click-to-copy inline `<code>` with a hover tooltip. */
const InlineCode = ({ children }: { children: ReactNode }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="relative group/inline-code inline-block">
      <code
        role="button"
        tabIndex={0}
        aria-label="Copy code to clipboard"
        onClick={handleCopy}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleCopy();
          }
        }}
        className="cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring text-[hsl(var(--brand-icon))] bg-[hsl(var(--brand-icon)/0.08)] border border-[hsl(var(--brand-icon)/0.18)] rounded px-1 py-0.5 font-mono text-[0.92em]"
      >
        {children}
      </code>
      {/* select-none keeps this label out of a normal text selection --
          otherwise dragging across the message sweeps "Click to copy" into
          the clipboard even though it's visually hidden (opacity-0). */}
      <span
        role="tooltip"
        className="select-none pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/inline-code:opacity-100 group-focus-within/inline-code:opacity-100 transition-opacity"
      >
        {copied ? "Copied!" : "Click to copy"}
      </span>
    </span>
  );
};

/** Click-to-copy code block with a hover tooltip. */
const CodeBlock = ({ children, className, ...rest }: HTMLAttributes<HTMLPreElement>) => {
  // "Copied!" appears where the person clicked, not above a block that may be scrolled away (copied-popup.tsx).
  const { copied, show: showCopied, popup: copiedPopup } = useCopiedPopup();

  const handleCopy = (event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>) => {
    // Respect an active text selection inside the block so users can still
    // copy a sub-string by dragging without triggering a full-block copy.
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    showCopied(event);
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Copy code to clipboard"
      onClick={handleCopy}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCopy(e);
        }
      }}
      className="relative group/code cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
    >
      {/* Wrap rather than scroll. `<pre>` defaults to `white-space: pre`, which
          turned every long URL, path or unbroken token into a horizontal
          scrollbar the reader had to drag. `pre-wrap` keeps real newlines and
          indentation while allowing soft wraps, and `overflow-wrap: anywhere`
          breaks a token that has no wrap opportunity at all -- `break-word`
          would leave the block's min-content width at the full token width and
          still overflow a width-constrained bubble. `overflow-x-auto` stays as
          the escape hatch for content that genuinely cannot break. */}
      <pre
        className={`${className ?? ""} max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere] text-[hsl(var(--brand-icon))]`}
        {...rest}
      >{children}</pre>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-2 right-2 p-1.5 rounded-xl bg-background/80 border border-border text-muted-foreground opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </span>
      {/* select-none: exclude the label from a normal drag-select + copy. Hidden while the pointer popup says Copied. */}
      {!copied && (
        <span
          role="tooltip"
          className="select-none pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
        >
          Click to copy
        </span>
      )}
      {copiedPopup}
    </div>
  );
};

const PREVIEW_URL_LINK_PREFIX = "preview-url://";
const CHAT_LOCATION_MARKER_URL = "player-one-chat-location:";
const SAFE_URL_PREFIXES = ["http://", "https://", "mailto:", "tel:", WORKSPACE_LINK_PREFIX, PREVIEW_URL_LINK_PREFIX, CHAT_LOCATION_MARKER_URL];

type MarkdownAstNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownAstNode[];
};

const CHAT_LOCATION_PATTERN = String.raw`\{\s*"fromEntryId"\s*:\s*"[^"\r\n]+"\s*,\s*"toEntryId"\s*:\s*"[^"\r\n]+"\s*\}`;
const CHAT_LOCATION_SKIP_NODES = new Set(["code", "inlineCode", "link", "linkReference"]);

function replaceChatLocationText(value: string): MarkdownAstNode[] | null {
  const pattern = new RegExp(CHAT_LOCATION_PATTERN, "g");
  const nodes: MarkdownAstNode[] = [];
  let cursor = 0;
  let match = pattern.exec(value);
  if (!match) return null;

  do {
    if (match.index > cursor) {
      nodes.push({ type: "text", value: value.slice(cursor, match.index) });
    }
    nodes.push({
      type: "link",
      url: CHAT_LOCATION_MARKER_URL,
      children: [{ type: "text", value: "Location in this chat" }],
    });
    cursor = match.index + match[0].length;
    match = pattern.exec(value);
  } while (match);

  if (cursor < value.length) {
    nodes.push({ type: "text", value: value.slice(cursor) });
  }
  return nodes;
}

/** Turns compaction citations into a standard Markdown link node. The custom
 * link renderer below displays the existing inline widget style without
 * placing internal transcript IDs in the DOM. */
function remarkChatLocationMarkers() {
  return (tree: MarkdownAstNode) => {
    const visit = (node: MarkdownAstNode) => {
      if (!node.children || CHAT_LOCATION_SKIP_NODES.has(node.type)) return;
      const children: MarkdownAstNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && typeof child.value === "string") {
          children.push(...(replaceChatLocationText(child.value) ?? [child]));
        } else {
          visit(child);
          children.push(child);
        }
      }
      node.children = children;
    };
    visit(tree);
  };
}

function textFromNode(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return textFromNode(child.props.children);
      }
      return "";
    })
    .join("");
}

function transformMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  if (SAFE_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) return trimmed;

  return "";
}

export type { WorkspaceOpenTarget } from "@/lib/workspace-link";

/** A path on this site resolved against the runtime's address, for a new browser tab; anything else as it is. */
function onRuntime(url: string, base: string | undefined): string {
  if (!url.startsWith("/") || url.startsWith("//") || !base) return url;
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

/** A runtime link's words, when they are words: not empty and not an address written out as its own text. */
function linkWords(children: React.ReactNode, href: string): string {
  const text = textFromNode(children).replace(/\s+/g, " ").trim();
  return text && text !== href && !/^(https?:\/\/|\/)/i.test(text) ? text : "";
}

/**
 * A runtime link around something other than words (a picture of the page): the picture stays and a click opens the
 * page or file beside the chat, as its chip would.
 */
function RuntimeLinkAround({
  page,
  file,
  onPreviewUrlOpen,
  onWorkspaceOpen,
  label,
  children,
}: {
  page?: PreviewUrlOpenTarget;
  file?: WorkspaceOpenTarget;
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  label: string;
  children: React.ReactNode;
}) {
  // The thread's handlers first, as the chips read them: a handler passed down can be stale.
  const fromThread = useContext(MessageCallbacksContext);
  const openPage = fromThread.onPreviewUrlOpen ?? onPreviewUrlOpen;
  const openFile = fromThread.onWorkspaceOpen ?? onWorkspaceOpen;
  const open = page && openPage ? () => openPage(page) : file && openFile ? () => openFile(file) : undefined;
  if (!open) return <>{children}</>;
  return (
    <button type="button" onClick={open} aria-label={`Open ${label}`} className="not-prose inline cursor-pointer appearance-none border-0 bg-transparent p-0 text-left">
      {children}
    </button>
  );
}

/** A URL's origin, or "" when there is none to read. */
function originOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * Target for a `preview-url://...` markdown link: an external URL the operator
 * can click in chat to open in the wide (or standard) preview pane. Used by
 * the host_site / interactive-page family — the agent emits a button-link, the
 * UI calls openUrlPreview when clicked. Solves the "I want a button that opens
 * in the preview, not a new tab" gap that workspace:// covers for local files
 * but plain URLs do not.
 */
export interface PreviewUrlOpenTarget {
  url: string;
  mode?: "standard" | "wide";
  /** Add a fresh internal query parameter before loading the iframe. */
  cacheBust?: boolean;
  /** Optional workspace backing this URL (for host_site mounts). When set,
   *  the preview pane auto-reloads the iframe whenever files in that
   *  workspace change. */
  workspaceId?: string;
  /** The link's words, for the tab's name ("Button Dash" rather than "Preview"). */
  title?: string;
}

function parsePreviewUrlHref(href: string): PreviewUrlOpenTarget | null {
  const raw = href.slice(PREVIEW_URL_LINK_PREFIX.length);
  if (!raw) return null;
  // preview-url://<encoded-url>[?mode=wide|standard][&workspaceId=...][&cacheBust=1]
  // The query string is appended AFTER the encoded URL; split on the LAST '?'
  // so any '?' inside the encoded URL is preserved. We only treat the trailing
  // segment as a query when its first token is one of our known params --
  // otherwise it's a '?' inside the URL itself and should stay encoded.
  const lastQ = raw.lastIndexOf("?");
  let urlPart = raw;
  let queryPart = "";
  if (
    lastQ !== -1 &&
    /^(mode=(wide|standard)|workspaceId=|cacheBust=)\b/.test(raw.slice(lastQ + 1))
  ) {
    urlPart = raw.slice(0, lastQ);
    queryPart = raw.slice(lastQ + 1);
  }
  let url: string;
  try {
    url = decodeURIComponent(urlPart);
  } catch {
    url = urlPart;
  }
  if (!url.startsWith("http://") && !url.startsWith("https://") && !url.startsWith("/")) return null;
  const params = new URLSearchParams(queryPart);
  const modeRaw = params.get("mode");
  const mode = modeRaw === "wide" || modeRaw === "standard" ? modeRaw : undefined;
  const workspaceIdRaw = params.get("workspaceId");
  const workspaceId = workspaceIdRaw ? workspaceIdRaw : undefined;
  const cacheBustRaw = params.get("cacheBust");
  const cacheBust = cacheBustRaw === "1" || cacheBustRaw === "true" ? true : undefined;
  return { url, mode, workspaceId, cacheBust };
}

/**
 * Single global coordinator for autoplaying inline audio bubbles. The
 * per-component scheduler this replaced raced when clips arrived seconds
 * apart (each scheduleAutoplay fired its own debounce, each played, the
 * pause-others fired too late to prevent concurrent playback).
 *
 * Design:
 *  - The selected `<InlineWorkspaceMedia>` calls
 *    `autoplayCoordinator.request(el, src)` once its media URL is ready.
 *  - Requests collect into a pending map; a single shared 300 ms debounce
 *    drains it. Whichever clip is **last in document order** at drain time
 *    wins, so duplicate mounts of the selected source collapse to one play.
 *  - Eligibility is decided upstream from transcript state: the first
 *    authoritative history snapshot is only a baseline, then exactly one new
 *    source in the latest conversational turn is selected. This coordinator
 *    never guesses freshness from filenames or wall-clock time.
 *  - Once a selected clip's URL has been attempted it's marked `seen` so a
 *    remount cannot replay it.
 *  - A capture-phase global `play` listener pauses every other `<audio>`
 *    on the page whenever one starts -- the "one at a time" guarantee,
 *    independent of how playback was triggered. This is what kills the
 *    "they're all playing at once" failure mode if any sneaks past the
 *    coordinator (e.g. preload heuristics, browser bugs).
 *
 * If browser policy rejects `play()` the catch is silent and the play
 * button is the fallback.
 */
const AUTOPLAY_DEBOUNCE_MS = 300;

interface PendingAutoplayRequest {
  key: string;
  onEnded?: (source: string) => void;
}

interface AutoplayCoordinator {
  pending: Map<HTMLAudioElement, PendingAutoplayRequest>;
  pendingKey: string | null;
  seen: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  globalListenerInstalled: boolean;
  request(el: HTMLAudioElement, key: string, onEnded?: (source: string) => void): void;
  flush(): void;
  installGlobalListenerOnce(): void;
}

const autoplayCoordinator: AutoplayCoordinator = {
  pending: new Map(),
  pendingKey: null,
  seen: new Set(),
  timer: null,
  globalListenerInstalled: false,

  installGlobalListenerOnce() {
    if (this.globalListenerInstalled || typeof document === "undefined") return;
    this.globalListenerInstalled = true;
    // One-at-a-time rule: whenever ANY audio starts playing, pause all other
    // audios on the page. Capture phase so we beat per-element handlers.
    document.addEventListener(
      "play",
      (e) => {
        const target = e.target;
        if (!(target instanceof HTMLAudioElement)) return;
        document.querySelectorAll<HTMLAudioElement>("audio").forEach((a) => {
          if (a !== target && !a.paused) a.pause();
        });
      },
      true,
    );
  },

  request(el, key, onEnded) {
    this.installGlobalListenerOnce();
    if (this.seen.has(key)) return;
    // A newer transcript target supersedes an older request that is still in
    // the debounce window. Never let document placement choose an old source.
    if (this.pendingKey !== key) {
      this.pending.clear();
      this.pendingKey = key;
    }
    this.pending.set(el, { key, onEnded });
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), AUTOPLAY_DEBOUNCE_MS);
  },

  flush() {
    this.timer = null;
    const requests: Array<[HTMLAudioElement, PendingAutoplayRequest]> = [];
    this.pending.forEach((request, element) => requests.push([element, request]));
    this.pending.clear();
    this.pendingKey = null;
    if (requests.length === 0) return;

    // Mark every request as seen -- played or skipped, this URL is decided.
    requests.forEach(([, request]) => this.seen.add(request.key));

    // Keep only elements still in the DOM.
    const alive = requests.filter(([el]) => document.body.contains(el));
    if (alive.length === 0) return;

    // Pick the last in document order -- that's the most recent clip the
    // user can see right now. compareDocumentPosition handles arbitrary
    // virtualisation / portal placement.
    alive.sort(([a], [b]) => {
        const pos = a.compareDocumentPosition(b);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return 0;
      });
    const winnerRequest = alive.at(-1);
    if (!winnerRequest) return;
    const [winner, request] = winnerRequest;
    // Defensive: if something already started this clip (manual click,
    // duplicate render race, browser preload heuristic), pause + rewind
    // before play() so we don't end up with two overlapping reads of the
    // same buffer ("doubled audio" effect the user reported).
    if (!winner.paused) {
      winner.pause();
    }
    cancelPendingAudioPlayback(winner);
    try { winner.currentTime = 0; } catch { /* may throw if not seekable yet */ }

    let removeCompletionListeners: (() => void) | undefined;
    if (request.onEnded) {
      const handlePause = () => {
        // A manual pause or another audio taking priority cancels hands-free
        // continuation. Only a natural end of this autoplay attempt counts.
        if (!winner.ended) removeCompletionListeners?.();
      };
      const handleEnded = () => {
        removeCompletionListeners?.();
        request.onEnded?.(request.key);
      };
      removeCompletionListeners = () => {
        winner.removeEventListener("pause", handlePause);
        winner.removeEventListener("ended", handleEnded);
      };
      winner.addEventListener("pause", handlePause);
      winner.addEventListener("ended", handleEnded);
    }

    void playAudioWithOutputPrime(winner).catch(() => {
      removeCompletionListeners?.();
      /* browser policy blocked -- play button is the fallback */
    });
  },
};

/** Module-scope cache of signed URLs so a remount doesn't flash a fresh
 *  fetch + audio reload. Keyed by the gateway-URL string we'd request a
 *  signature for, so different runtimes (or path changes) miss the cache
 *  as intended.
 *
 *  Paired in-flight map: gateway.signedUrl() is NOT idempotent (each call
 *  returns a fresh URL with a new token/timestamp). When multiple audio
 *  components mount in parallel and all miss the cache, each one races a
 *  separate fetch, each gets a different signed URL, the cache stores
 *  whichever wrote last, and the others' state drifts out of sync with
 *  the cache -- every subsequent effect run then "corrects" their state
 *  to the cached value, which changes the audio `src` attribute and
 *  triggers a browser reload. The in-flight map deduplicates parallel
 *  fetches so every caller for the same key gets the same URL. */
const signedUrlCache = new Map<string, string>();
const signedUrlInflight = new Map<string, Promise<string>>();

function fetchSignedUrlOnce(
  key: string,
  gateway: { signedUrl: (u: string) => Promise<string> },
): Promise<string> {
  const cached = signedUrlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = signedUrlInflight.get(key);
  if (inflight) return inflight;
  const p = gateway.signedUrl(key).then((signed) => {
    signedUrlCache.set(key, signed);
    signedUrlInflight.delete(key);
    return signed;
  });
  signedUrlInflight.set(key, p);
  return p;
}

/** Resolves a workspace:// URL to a signed HTTP URL and renders via FileViewer.
 *  For short audio clips, pass `compact` to render the native HTML5 player
 *  instead of the WaveSurfer-based FileViewer (which is overkill for ~60s
 *  pronunciations and voice replies). `autoplay` is honoured only for the one
 *  source selected from a post-hydration transcript delta.
 *  Assistant speech is ordinary message text. `caption` remains transport
 *  metadata for older audio tags; the compact assistant control does not
 *  render a separate title or transcript panel.
 *
 *  Wrapped in React.memo + paired with a stable `key={src}` at every call
 *  site so streaming markdown re-renders don't tear down the audio element
 *  (which would reset metadata, restart the network fetch, and flicker the
 *  controls back to "0:00"). */
const InlineWorkspaceMedia = memo(function InlineWorkspaceMedia({ src, mediaType, compact, autoplay, autoplayGroup = AGENT_AUDIO_AUTOPLAY_GROUP, caption }: { src: string; mediaType: "video" | "audio"; compact?: boolean; autoplay?: boolean; autoplayGroup?: string; caption?: string }) {
  bumpRender("InlineWorkspaceMedia");
  const gateway = useGateway();
  const autoplayTargets = useContext(ChatAudioAutoplayTargetsContext);
  const playbackEvents = useContext(ChatAudioPlaybackEventsContext);

  const parsed = useMemo(() => {
    if (!src.startsWith(WORKSPACE_LINK_PREFIX)) return null;
    return parseWorkspaceHref(src);
  }, [src]);

  // Stable cache key for the signing request. Used both to seed initial
  // signedUrl state (avoiding the "Loading audio..." flash on remount) and
  // to memoise the fetch.
  const cacheKey = useMemo(() => {
    if (!parsed?.workspaceId || !parsed?.path) return null;
    const base = gateway.httpBaseUrl;
    if (!base) return null;
    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", parsed.workspaceId);
    u.searchParams.set("path", parsed.path);
    return u.toString();
  }, [parsed, gateway.httpBaseUrl]);

  const [signedUrl, setSignedUrl] = useState<string | undefined>(() =>
    cacheKey ? signedUrlCache.get(cacheKey) : undefined,
  );

  const directUrl = useMemo(() => {
    if (parsed) return null;
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      return new URL(src, gateway.httpBaseUrl).toString();
    }
    return src;
  }, [gateway.httpBaseUrl, parsed, src]);

  const fileName = parsed?.path?.split("/").pop() ?? "";
  const mimeType = useMemo(() => mime.getType(fileName) ?? (mediaType === "video" ? "video/webm" : "audio/mpeg"), [fileName, mediaType]);

  useEffect(() => {
    // Once we have a signed URL for this component, never overwrite it. Every
    // re-render that touches the runtime object (token rotation, stream
    // chunks bumping context, etc.) used to drop us back through this effect
    // and re-set the URL, which the browser sees as a real `src` change and
    // unloads + reloads the audio -- visible as constant flicker during
    // streaming. The fetch-once helper handles the multi-mount race separately.
    if (signedUrl) return;
    if (!cacheKey || !gateway.token) return;
    let cancelled = false;
    fetchSignedUrlOnce(cacheKey, gateway).then((url) => {
      if (!cancelled) setSignedUrl(url);
    });
    return () => { cancelled = true; };
  }, [cacheKey, gateway, signedUrl]);

  const playableAudioUrl = parsed ? signedUrl : directUrl;
  const selectedForAutoplay =
    autoplay && autoplayTargets[autoplayGroup] === src;

  // Autoplay: compact-only and transcript-selected. The audio element lives in
  // the persistent cache, so look it up by its resolved media URL rather than
  // waiting on the forwarded ref. History hydration never selects a source;
  // the coordinator handles last-wins, remount dedupe, and pause-others.
  useEffect(() => {
    if (!selectedForAutoplay || !compact || mediaType !== "audio") return;
    if (!playableAudioUrl) return;
    const el = getOrCreatePersistentAudio(playableAudioUrl);
    autoplayCoordinator.request(el, src, (source) => playbackEvents?.emitEnded(source));
  }, [compact, mediaType, playableAudioUrl, playbackEvents, selectedForAutoplay, src]);

  if (!parsed) {
    // Not a workspace URL -- relative runtime paths were resolved above.
    const resolvedSrc = directUrl ?? src;
    const inferredMime = mime.getType(resolvedSrc.split("?")[0]) ?? (mediaType === "video" ? "video/mp4" : "audio/mpeg");
    const inferredName = resolvedSrc.split("/").pop()?.split("?")[0] ?? "";
    if (compact && mediaType === "audio") {
      return <CompactAudio src={resolvedSrc} caption={caption} variant="assistant" />;
    }
    return (
      <div className="not-prose my-2 rounded-lg border border-border overflow-hidden">
        <FileViewer content="" mimeType={inferredMime} directUrl={resolvedSrc} fileName={inferredName} />
      </div>
    );
  }

  // Keep the complete text-and-controls frame mounted while the signed URL is
  // resolving. CompactAudio does not create an <audio> node until src exists,
  // so the browser still gets one clean media load without an empty-src cycle.
  if (compact && mediaType === "audio") {
    return <CompactAudio src={signedUrl} caption={caption} variant="assistant" />;
  }

  if (!signedUrl) {
    return (
      <div className="not-prose my-2 flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading {mediaType}...
      </div>
    );
  }

  return (
    <div className="my-2 [&_.plyr]:shadow-none">
      <FileViewer content="" mimeType={mimeType} directUrl={signedUrl} fileName={fileName} />
    </div>
  );
});

/**
 * Stable renderer for Markdown audio nodes. Keeping this component at module
 * scope is important: an inline renderer becomes a new React component type
 * on every streamed text update, which tears down the whole audio frame.
 */
function MarkdownAudio({
  node,
  src,
}: ComponentPropsWithoutRef<"audio"> & { node?: HastElement; children?: ReactNode }) {
  let mediaSrc = src ?? "";
  if (!mediaSrc && node?.children) {
    for (const child of node.children) {
      if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
        mediaSrc = child.properties.src;
        break;
      }
    }
  }

  // `data-compact` (set by audio_say on every clip) opts into the small
  // native player. `data-autoplay` is only permission to try;
  // transcript state still selects one newly observed source. An optional
  // `data-autoplay-group` selects an independent target channel and defaults
  // to agent-audio. `data-caption` is retained for older transcript records
  // but is not a player title.
  const compact = Boolean(node?.properties?.dataCompact);
  const autoplay = Boolean(node?.properties?.dataAutoplay);
  const autoplayGroupProp = node?.properties?.dataAutoplayGroup;
  const autoplayGroup = typeof autoplayGroupProp === "string" && autoplayGroupProp.trim()
    ? autoplayGroupProp
    : AGENT_AUDIO_AUTOPLAY_GROUP;
  const captionProp = node?.properties?.dataCaption;
  const caption = typeof captionProp === "string" && captionProp.trim()
    ? captionProp
    : undefined;

  return (
    <InlineWorkspaceMedia
      key={mediaSrc}
      src={mediaSrc}
      mediaType="audio"
      compact={compact}
      autoplay={autoplay}
      autoplayGroup={autoplayGroup}
      caption={caption}
    />
  );
}

/** Resolves relative runtime paths (`/__files__/`, `/__jobs__/`) against the
 *  runtime origin so markdown images work outside same-origin deployments
 *  (e.g. local Vite at :3248 talking to a runtime on another port). Renders an
 *  inline expiry/error notice on load failure — serve-file URLs are
 *  short-lived, so a broken image otherwise becomes a permanent dead pixel in
 *  chat history. */
function InlineImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const gateway = useGateway();
  const [errored, setErrored] = useState(false);
  // Only the Sidekick side panel sets this: there a picture opens in the
  // panel's own overlay rather than staying an inert `<img>` or leaving for
  // the browser (SIDEBAR.md, "Previews"). In the ordinary web app it is
  // undefined and the image below renders exactly as it always has.
  const { onImagePreviewOpen } = useContext(MessageCallbacksContext);

  const resolvedSrc = useMemo(() => {
    if (!src) return "";
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      try {
        return new URL(src, gateway.httpBaseUrl).toString();
      } catch {
        return src;
      }
    }
    return src;
  }, [src, gateway.httpBaseUrl]);

  if (!resolvedSrc) return null;

  if (errored) {
    const isQr = (alt ?? "").toLowerCase().includes("qr") || (src ?? "").toLowerCase().includes("qr");
    return (
      <span className="not-prose my-2 inline-flex items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-sm text-muted-foreground">
        <ImageOff className="h-4 w-4 shrink-0" />
        <span>
          {isQr
            ? "QR code expired or failed to load — ask the agent to generate a fresh one."
            : "Image failed to load."}
        </span>
      </span>
    );
  }

  const image = <img src={resolvedSrc} alt={alt} title={title} onError={() => setErrored(true)} />;
  if (!onImagePreviewOpen) return image;

  const label = alt ? `Open ${alt}` : "Open image";
  return (
    <button
      type="button"
      onClick={() => onImagePreviewOpen({ url: resolvedSrc, fileName: alt || undefined })}
      title={title || label}
      aria-label={label}
      className="not-prose block cursor-zoom-in appearance-none border-0 bg-transparent p-0 text-left"
    >
      {image}
    </button>
  );
}

/**
 * A link in a reply that opens something beside the chat: a soft opaque chip
 * the size of the line's text, so a reply does not reflow around it. No
 * border and no translucent fill under the words (private-repo/1p/plans/ui-shell/ ruling 4,
 * and the borders traded for soft fills, 2026-10-13). The fill is the Hover
 * tone, and the Active tone in dark, where the Hover tone is the card's own and
 * a chip in a bubble or a card would vanish. Hover lifts it one tier; the
 * keyboard ring is the site's own `:focus-visible`. The label truncates and the
 * full name is in the tooltip.
 */
const LINK_CHIP_CLASS =
  "not-prose inline-flex max-w-full cursor-pointer items-baseline gap-1.5 rounded-lg bg-muted px-2 py-px align-baseline text-sm leading-5 text-foreground no-underline transition-[background-color,box-shadow] duration-150 hover:bg-sidebar-primary hover:text-foreground hover:shadow-raised dark:bg-sidebar-primary";

function LinkChipBody({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <>
      <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 self-center text-muted-foreground" />
      <span className="min-w-0 truncate">{label}</span>
    </>
  );
}

/** A picture on this site: a bare path on the runtime, or a workspace file. */
function isThisSitePicture(src: string): boolean {
  return (src.startsWith("/") && !src.startsWith("//")) || src.toLowerCase().startsWith(WORKSPACE_LINK_PREFIX);
}

/**
 * A picture in words another instance wrote, drawn as a link chip that names
 * it, so nothing is fetched until the reader opens it (sharing security review
 * item 6). Drawn as an image it would load the moment the chat renders and
 * tell its host the reader's address, browser and reading time.
 */
function ForeignPictureLink({ src, alt }: { src: string; alt?: string }) {
  let host = "";
  try {
    host = new URL(src).host;
  } catch {
    host = "";
  }
  const label = alt?.trim() || host || "Picture";
  return (
    <a href={src} target="_blank" rel="noopener noreferrer" title={src} className={LINK_CHIP_CLASS} data-foreign-picture="true">
      <LinkChipBody icon={ImageIcon} label={label} />
    </a>
  );
}

/**
 * A `workspace://` link: its icon says what it opens (a page, a PDF, a folder,
 * lib/workspace-link-kind). The thread's handler opens it beside the chat. It
 * is read from the context first, because MarkdownText's memo keeps the props
 * of its first render, and a handler passed down then can be stale (a chat
 * opened wide and then narrowed to a phone would keep the wide one). A surface
 * with no handler at all (nowhere beside it to open one) links to the
 * workspace's Files page instead, so the chip is never a click that does nothing.
 */
function WorkspaceLinkChip({
  target,
  label,
  onOpen,
}: {
  target: WorkspaceOpenTarget;
  label: string;
  onOpen?: (target: WorkspaceOpenTarget) => void;
}) {
  const fromThread = useContext(MessageCallbacksContext).onWorkspaceOpen;
  const { sidebar: linksLeaveTheWebView } = usePresentation();
  const open = fromThread ?? onOpen;
  const body = <LinkChipBody icon={workspaceLinkIcon(target)} label={label} />;
  const tooltip = target.path || label;
  const ariaLabel = `Open ${label}`;
  if (open) {
    return (
      <button type="button" onClick={() => open(target)} title={tooltip} aria-label={ariaLabel} className={LINK_CHIP_CLASS}>
        {body}
      </button>
    );
  }
  const route = workspaceLinkRoute(target);
  if (linksLeaveTheWebView) {
    return (
      <a href={route} target="_blank" rel="noopener noreferrer" title={tooltip} aria-label={ariaLabel} className={LINK_CHIP_CLASS}>
        {body}
      </a>
    );
  }
  return (
    <Link to={route} title={tooltip} aria-label={ariaLabel} className={LINK_CHIP_CLASS}>
      {body}
    </Link>
  );
}

/**
 * A `preview-url://` link: the page opens beside the chat, or in a new browser
 * tab where nothing can open it there. The thread's handler comes first, as for
 * a workspace link.
 */
function PreviewUrlChip({
  target,
  label,
  onOpen,
}: {
  target: PreviewUrlOpenTarget;
  label: string;
  onOpen?: (target: PreviewUrlOpenTarget) => void;
}) {
  const fromThread = useContext(MessageCallbacksContext).onPreviewUrlOpen;
  const gateway = useGateway();
  const open = fromThread ?? onOpen;
  const body = <LinkChipBody icon={PanelRightOpen} label={label} />;
  const ariaLabel = `Open ${label}`;
  if (open) {
    return (
      <button type="button" onClick={() => open(target)} title={target.url} aria-label={ariaLabel} className={LINK_CHIP_CLASS}>
        {body}
      </button>
    );
  }
  // Nowhere beside the chat to open it: a new browser tab, a path on this site resolved against the runtime.
  const href = onRuntime(target.url, gateway?.httpBaseUrl);
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" title={target.url} aria-label={ariaLabel} className={LINK_CHIP_CLASS}>
      {body}
    </a>
  );
}

interface MarkdownTextProps {
  text: string;
  /** Raw HTML is required for trusted assistant media tags. Disable it for
   *  operator-authored text so tags are displayed literally. */
  allowHtml?: boolean;
  /** The words came from another instance (a share member, a paired peer, a
   *  visitor): raw HTML stays literal whatever `allowHtml` says, and a picture
   *  that is not on this site draws as a link chip, so the chat fetches
   *  nothing a stranger named. */
  untrustedMedia?: boolean;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
}

/** HTML tags that ReactMarkdown swaps into a custom React component (audio
 *  player, video player, sandboxed iframe). While the tag is mid-stream the
 *  raw markup briefly shows as text before rehype-raw recognises the complete
 *  element — the visible "flash of HTML" during a streaming response. Other
 *  tags (`<a>`, `<code>`, etc) render acceptably as plain text in the
 *  meantime so we leave them alone. Frank's c71d91d1 generalised this from
 *  the earlier audio-only `hideIncompleteAudioTags`.
 */
const STREAMING_HIDE_TAGS = ["audio", "video", "iframe"] as const;

/** Strip any tag from `STREAMING_HIDE_TAGS` whose matching close hasn't
 *  arrived yet. Complete pairs are passed through untouched. */
function hideIncompleteHtml(text: string): string {
  let result = text;
  for (const tag of STREAMING_HIDE_TAGS) {
    if (result.indexOf(`<${tag}`) === -1) continue;
    let out = "";
    let pos = 0;
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}>`;
    while (pos < result.length) {
      const open = result.indexOf(openNeedle, pos);
      if (open === -1) {
        out += result.slice(pos);
        break;
      }
      // Tag-name boundary check: `<videofoo` shouldn't match `<video`.
      const afterName = result.charCodeAt(open + openNeedle.length);
      const isBoundary = afterName === 32 || afterName === 9 || afterName === 10
        || afterName === 13 || afterName === 47 || afterName === 62; // space, tab, \n, \r, /, >
      if (!isBoundary) {
        out += result.slice(pos, open + openNeedle.length);
        pos = open + openNeedle.length;
        continue;
      }
      out += result.slice(pos, open);
      const close = result.indexOf(closeNeedle, open);
      if (close === -1) break; // tail is mid-stream; hide from here on
      const endOfClose = close + closeNeedle.length;
      out += result.slice(open, endOfClose);
      pos = endOfClose;
    }
    result = out;
  }
  return result;
}

/** Renders text content as markdown and supports workspace and preview link cards.
 *
 *  Memoised on `text`, `allowHtml` and `untrustedMedia` (see exported `MarkdownText` below).
 *  Callback props are not part of the equality check because their behaviour is stable
 *  and including them would defeat memo, since most parents create fresh
 *  function references each render. Text and HTML trust are the only values
 *  that drive ReactMarkdown's expensive re-parse on each streaming chunk —
 *  Frank's perf fix from ce47a703.
 */
const MarkdownTextInner = ({
  text,
  allowHtml = true,
  untrustedMedia = false,
  onWorkspaceOpen,
  onPreviewUrlOpen,
}: MarkdownTextProps) => {
  // Raw tags are media too (`<img>`, `<iframe>`, `<video>`), so untrusted words never parse them.
  const rawHtml = allowHtml && !untrustedMedia;
  // Old transcripts carry raw `workspace://` paths; a space in one would drop
  // the link to plain text, so it is encoded before parsing (#871).
  const cleanText = repairLegacyWorkspaceLinks(rawHtml ? hideIncompleteHtml(text) : text);
  // The Sidekick side panel's web view has exactly one allowed destination,
  // its own page, so every link the agent produces opens in the default
  // browser -- same-site ones included (private-repo/1p/plans/sidekick/sections/24-side-panel.md,
  // "Navigation policy"). The shell cancels the new-window request and hands
  // it to the browser; marking the link here is the page half of that rule, so
  // the two layers agree instead of one silently overriding the other.
  const { sidebar: linksLeaveTheWebView } = usePresentation();
  // This site's own origins (the page's and the runtime's), for links to the runtime's paths (lib/site-link.ts).
  const gateway = useGateway();
  const siteOrigins = [typeof window === "undefined" ? "" : window.location.origin, originOf(gateway?.httpBaseUrl)].filter(Boolean);
  const hasChatLocationMarkers =
    cleanText.includes('"fromEntryId"') && cleanText.includes('"toEntryId"');
  return (
  <div className="prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground prose-h1:text-xl prose-h2:text-lg prose-h3:text-base prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-li:text-foreground prose-strong:text-foreground prose-pre:my-2 prose-pre:bg-muted prose-pre:text-foreground prose-code:text-sm prose-code:bg-muted prose-code:rounded prose-code:px-1.5 prose-code:py-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed">
    <ReactMarkdown
      remarkPlugins={[
        remarkGfm,
        remarkBreaks,
        ...(hasChatLocationMarkers ? [remarkChatLocationMarkers] : []),
      ]}
      rehypePlugins={
        rawHtml ? [rehypeRaw, [rehypeSanitize, mediaSanitizeSchema]] : []
      }
      urlTransform={transformMarkdownUrl}
      components={{
        pre: CodeBlock,
        code: ({ className, children, node: _node, ...props }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) => {
          // Block code (inside <pre>) is handled by CodeBlock — pass through.
          // Detect block via `language-` className or multi-line content.
          const text = typeof children === "string" ? children : "";
          const isBlock = (className && className.startsWith("language-")) || text.includes("\n");
          if (isBlock) {
            return <code className={className} {...props}>{children}</code>;
          }
          return <InlineCode>{children}</InlineCode>;
        },
        a: ({ href, children, node: _node, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) => {
          if (href === CHAT_LOCATION_MARKER_URL) {
            return (
              <span
                role="img"
                aria-label="Location in this chat"
                title="Location in this chat"
                className="not-prose mx-0.5 inline-flex h-4 w-4 select-none items-center justify-center rounded-full border border-border bg-muted/50 align-middle text-muted-foreground"
              >
                <MapPin aria-hidden="true" className="h-2.5 w-2.5" />
              </span>
            );
          }

          if (href?.startsWith(WORKSPACE_LINK_PREFIX)) {
            const parsed = parseWorkspaceHref(href);
            const label = textFromNode(children) || parsed.path?.replace(/\/+$/, "").split("/").pop() || "Workspace";
            return <WorkspaceLinkChip target={parsed} label={label} onOpen={onWorkspaceOpen} />;
          }

          if (href?.startsWith(PREVIEW_URL_LINK_PREFIX)) {
            const parsed = parsePreviewUrlHref(href);
            if (parsed) {
              return <PreviewUrlChip target={parsed} label={textFromNode(children) || "Preview"} onOpen={onPreviewUrlOpen} />;
            }
          }

          if (!href) {
            return <span className="text-foreground">{children}</span>;
          }

          // A path of the runtime's on this site (a hosted page, a workspace file, a served picture): never the app's
          // router. A hosted page opens as a tab beside the chat and a workspace file as a file tab, through the same
          // handlers as their chips (operator, 2026-10-13: the preview link went to "page not found").
          const sitePath = sitePathOf(href, siteOrigins);
          if (sitePath) {
            const words = linkWords(children, href);
            const pictured = !textFromNode(children).trim() && children != null;
            if (isHostedSitePath(sitePath)) {
              const target = { url: sitePath, ...(words ? { title: words } : {}) };
              if (pictured) {
                return (
                  <RuntimeLinkAround page={target} onPreviewUrlOpen={onPreviewUrlOpen} label={words || "the page"}>
                    {children}
                  </RuntimeLinkAround>
                );
              }
              return <PreviewUrlChip target={target} label={words || "Preview"} onOpen={onPreviewUrlOpen} />;
            }
            const file = workspaceFileTargetOf(sitePath);
            if (file) {
              if (pictured) {
                return (
                  <RuntimeLinkAround file={file} onWorkspaceOpen={onWorkspaceOpen} label={words || "the file"}>
                    {children}
                  </RuntimeLinkAround>
                );
              }
              return <WorkspaceLinkChip target={file} label={words || file.path?.split("/").pop() || "File"} onOpen={onWorkspaceOpen} />;
            }
            const resolved = onRuntime(sitePath, gateway?.httpBaseUrl);
            return (
              <a {...props} href={resolved} target="_blank" rel="noopener noreferrer" className="text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80">
                {children}
              </a>
            );
          }

          // Relative SPA path (e.g. `/jobs/<id>`, `/manage/memories`). The
          // webchat lives inside the Player One UI, so internal links must stay
          // in-app — never `target="_blank"` and never a full page reload.
          // `//foo` is a protocol-relative external URL; explicitly excluded.
          if (href.startsWith("/") && !href.startsWith("//") && !linksLeaveTheWebView) {
            return (
              <Link {...props} to={href} className="text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80">
                {children}
              </Link>
            );
          }

          return (
            <a {...props} href={href} target="_blank" rel="noopener noreferrer" className="text-[hsl(var(--brand-icon))] underline underline-offset-2 hover:opacity-80">
              {children}
            </a>
          );
        },
        video: ({ node, src, children, ...props }: ComponentPropsWithoutRef<"video"> & { node?: HastElement; children?: React.ReactNode }) => {
          // src can be on the <video> tag or on a <source> child
          let mediaSrc = src ?? "";
          if (!mediaSrc && node?.children) {
            for (const child of node.children) {
              if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
                mediaSrc = child.properties.src;
                break;
              }
            }
          }
          return <InlineWorkspaceMedia src={mediaSrc} mediaType="video" />;
        },
        audio: MarkdownAudio,
        img: ({ node: _node, src, alt, title }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) => {
          const source = typeof src === "string" ? src : undefined;
          const words = typeof alt === "string" ? alt : undefined;
          if (untrustedMedia && source && !isThisSitePicture(source)) {
            return <ForeignPictureLink src={source} alt={words} />;
          }
          return <InlineImage src={source} alt={words} title={typeof title === "string" ? title : undefined} />;
        },
        iframe: ({ node: _node, style, ...props }: ComponentPropsWithoutRef<"iframe"> & { node?: unknown }) => (
          <iframe
            {...props}
            // An embed served from this site never keeps its origin, whose storage holds the device's key (#61).
            sandbox={chatEmbedSandbox(props.src, siteOrigins, typeof window === "undefined" ? "http://localhost/" : window.location.href)}
            loading="lazy"
            className="not-prose my-2 w-full rounded-lg border border-border"
            // Apply the embed's own style first, then force our containment
            // last so a pasted embed can't break out of its bubble and overlay
            // the chat (e.g. style="position:fixed" or a width wider than the
            // message column). #41
            style={{
              minHeight: 400,
              ...((style as React.CSSProperties) || {}),
              position: "relative",
              width: "100%",
              maxWidth: "100%",
            }}
          />
        ),
      }}
    >
      {cleanText}
    </ReactMarkdown>
  </div>
  );
};

export const MarkdownText = memo(
  MarkdownTextInner,
  (prev, next) =>
    prev.text === next.text && prev.allowHtml === next.allowHtml && prev.untrustedMedia === next.untrustedMedia,
);
