// The Thread shell: viewport, progressive message-window loading, empty/centred
// states, the message list, and the composer + voice orb. Wires the message
// callbacks and streaming flags into context for the message components.

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { ThreadPrimitive, ComposerPrimitive, useMessage } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { ArrowDown, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useNow } from "@/hooks/useNow";
import VoiceOrb from "@/components/voice/VoiceOrb";
import FlowingRope from "@/components/FlowingRope";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useMessageWindow, useChatLoadingHistory } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ArtifactStreamingContext, CompactLayoutContext, HiddenSystemNoticesContext, MessageCallbacksContext, NowContext, type MessageCallbacks } from "./contexts";
import type { PreviewUrlOpenTarget, WorkspaceOpenTarget } from "./markdown";
import { Composer } from "./composer";
import { UserMessage } from "./UserMessage";
import { AssistantMessage } from "./AssistantMessage";
import { SystemMessage } from "./SystemMessage";

/** Entrance bounce for genuinely-new messages. Gating on message recency
 *  (createdAt within ~2.5s of mount) -- not a global "live" flag -- means the
 *  initial history load and scroll-up load-older (both old timestamps) never
 *  bounce; only a fresh send or streamed reply does. Latched at mount via
 *  useState so streaming / poll / reconcile re-renders never re-fire it. The
 *  bounce is transform-only (see `.bounce-in`) so it can't reflow neighbours. */
function withBounceIn(Comp: ComponentType): ComponentType {
  return function BounceInMessage() {
    const message = useMessage();
    const [bounce] = useState(
      () => message.createdAt instanceof Date && Date.now() - message.createdAt.getTime() < 2500,
    );
    if (!bounce) return <Comp />;
    return (
      <div className="bounce-in">
        <Comp />
      </div>
    );
  };
}
const BounceUserMessage = withBounceIn(UserMessage);
const BounceAssistantMessage = withBounceIn(AssistantMessage);

// How close to the bottom (in px) keeps the thread auto-following new content.
// assistant-ui's own autoScroll only re-pins within 1px of the bottom (far too
// strict -- it lets go the moment a streamed chunk lands or you nudge up), so we
// run our own lock at this distance. Bump it up to make the lock stickier; drop
// it to let go sooner.
const SCROLL_LOCK_PX = 300;

/** Reports mount/unmount so the parent can track whether the thread is empty. */
function EmptyStateTracker({ onChange }: { onChange: (empty: boolean) => void }) {
  useEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

function ChatSkeleton() {
  return (
    <div className="w-full max-w-[720px] mx-auto space-y-5 p-4 animate-pulse">
      {/* User bubble */}
      <div className="flex justify-end">
        <div className="bg-muted rounded-lg px-4 py-2.5 max-w-[65%] space-y-1.5">
          <div className="h-3 bg-muted-foreground/10 rounded w-48" />
          <div className="h-3 bg-muted-foreground/10 rounded w-32" />
        </div>
      </div>
      {/* Assistant block */}
      <div className="space-y-2">
        <div className="h-3 bg-muted-foreground/10 rounded w-72" />
        <div className="h-3 bg-muted-foreground/10 rounded w-56" />
        <div className="h-3 bg-muted-foreground/10 rounded w-64" />
      </div>
    </div>
  );
}

/** Quiet empty-state hint for an opened session that has finished loading and
 *  turned out to have no messages. Deliberately understated (no homepage). */
const emptySessionHint = (
  <div className="flex items-center justify-center h-full">
    <div className="text-center space-y-2">
      <p className="text-sm text-muted-foreground">No messages yet.</p>
      <p className="text-xs text-muted-foreground/60">Start a conversation with this agent.</p>
    </div>
  </div>
);

/** Stable empty default so the HiddenSystemNoticesContext provider value
 *  doesn't churn when no notices are hidden (the common case). */
const NO_HIDDEN_NOTICES: readonly string[] = [];

interface ThreadProps {
  welcomeMessage?: ReactNode;
  composerExtra?: ReactNode;
  placeholder?: string;
  compact?: boolean;
  /** Squeezed side-chat next to a wide preview pane. Tightens horizontal
   *  padding to ~4px, drops the centred-column max-width, removes the
   *  right-side user avatar (keeps the name), and prevents horizontal scroll.
   *  Distinct from `compact` (mobile) so the other chat forms stay untouched. */
  squeezed?: boolean;
  topRight?: ReactNode;
  /** Rendered in-flow directly above the composer (the agent-card slider). Its
   *  height changes (0 <-> N as cards appear/disappear) push the chat content
   *  up; the viewport is re-pinned to the bottom across the change when the
   *  operator is already at the bottom. */
  aboveComposer?: ReactNode;
  onArtifactOpen?: (artifactId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Called when the user clicks a `preview-url://...` markdown link --
   *  opens the given external URL in the wide/standard preview pane. */
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
  onNewChat?: () => void;
  /** True when the assistant is streaming an artifact block (content stripped from chat). */
  artifactStreaming?: boolean;
  /** When true, vertically centre the composer when the thread has no messages. */
  centerOnEmpty?: boolean;
  /** True while the session's history is still being fetched. Gates the loading
   *  skeleton on an opened session: skeleton shows while loading, then drops to
   *  a quiet empty state once the fetch confirms the session has no messages. */
  historyLoading?: boolean;
  /** Content rendered below the composer when centered (e.g. a chat-history link). */
  centerFooter?: ReactNode;
  /** System-notice discriminators this stream hides (matched against a
   *  notice's `type` and `data.source`). The site-assist panel passes
   *  `["surface"]` so its own attach/detach notices don't clutter it. */
  hiddenSystemNotices?: readonly string[];
  /** Called when the user clicks the voice call button in the composer. */
  onVoiceCall?: () => void;
  /** When true, the composer is replaced by the voice orb. */
  voiceMode?: boolean;
  /** Called when the voice call ends (orb returns to idle). */
  onVoiceEnd?: () => void;
  /** Active chat session key -- passed to VoiceOrb so voice uses the same session. */
  voiceSessionKey?: string;
  /** Agent ID for the current chat -- passed to VoiceOrb so voice routes through this agent. */
  agentName?: string;
  /** Called when the voice session is created with the backend session key. */
  onVoiceSessionCreated?: (sessionKey: string) => void;
  /** Called when the user forks the chat at the given transcript sequences. */
  onForkAtMessage?: (transcriptSeqs: number[]) => void;
  /** Called when the user deletes the messages at the given transcript sequences. */
  onDeleteMessage?: (transcriptSeqs: number[]) => void;
  /** Called when the user rewinds the chat to the given transcript sequences. */
  onRewindToMessage?: (transcriptSeqs: number[]) => void;
  /** Called when the user replays (try again) a message. */
  onReplayMessage?: (transcriptSeqs: number[], messageText: string) => void;
  /** Hide the file attachment button in the composer. */
  hideAttachments?: boolean;
  /** Hide the voice call (AudioLines) button in the composer. */
  hideVoiceCall?: boolean;
}
// Auto-loading sentinel -- triggers loadOlder when visible for 100ms

function LoadOlderSentinel({
  loadOlder,
  rootRef,
  enabled,
}: {
  loadOlder: () => void;
  rootRef?: RefObject<HTMLElement | null>;
  /** Arms the observer. The probe element itself stays mounted regardless:
   *  the thread column's space-y-4 gives the first message a top margin as
   *  soon as ANY first sibling exists, so even this 1px probe mounting or
   *  unmounting shifts the whole thread by ~17px. Permanent probe, toggled
   *  behaviour. */
  enabled: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    const root = rootRef?.current ?? null;
    // Prefetch the next older page ~one viewport-height BEFORE the sentinel
    // reaches the top, so content fills in above the user rather than making
    // them hit the empty top first. A positive top rootMargin grows the root's
    // top edge by a page, so the sentinel counts as "visible" while it's still
    // a screen away. Scope the observer's root to the scroll container so "a
    // page" is exactly its height.
    const pageMargin = root && root.clientHeight > 0 ? Math.round(root.clientHeight) : 800;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          timer = setTimeout(() => loadOlderRef.current(), 100);
        } else if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
      { root, rootMargin: `${pageMargin}px 0px 0px 0px`, threshold: 0 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [rootRef, enabled]);

  // Invisible probe -- no inline spinner. A visible box here flashed at the
  // top of short chats on open (the whole thread fits the viewport, so the
  // sentinel is "reached" instantly, fires a fetch that comes back empty, and
  // vanishes -- a pointless spinner plus a layout shift). Feedback for a
  // genuinely slow fetch is the floating chip in Thread instead, which is
  // layout-neutral. h-px rather than h-0: a zero-area target makes
  // IntersectionObserver behave inconsistently across engines.
  return <div ref={ref} className="w-full h-px" aria-hidden />;
}

/** Hosts the single relative-time ticker. Isolated in its own component so the
 *  30s tick re-renders only the NowContext consumers (the timestamp leaves),
 *  not the whole Thread -- `children` keeps a stable reference across ticks. */
function NowProvider({ children }: { children: ReactNode }) {
  const now = useNow();
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}

/** Floating jump-to-bottom affordance above the composer, shown whenever the
 *  operator is scrolled clear of the bottom (~20% of a screen). One slot, two
 *  labels: "New messages" when content has arrived/grown below since they left
 *  the bottom, otherwise "Scroll to end" (just reading back through history).
 *  Clicking jumps to the bottom with an instant scroll so assistant-ui re-pins
 *  and follows the stream. Driven off the viewport DOM node, not assistant-ui
 *  internals. */
function ScrollToBottomPill({
  viewportRef,
  contentRef,
  onJump,
}: {
  viewportRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  /** Shared engage-and-hold jump (same as the composer's on-send scroll): a
   *  plain one-shot scrollTo lands short while content is still settling and
   *  strands the operator above the bottom with the latch stuck released. */
  onJump: () => void;
}) {
  // Identity of the newest message, keyed by its timestamp. The window is
  // end-anchored, so the last message is always the newest; its createdAt is
  // prepend-invariant (loading older history above never changes it) -- unlike
  // the assistant-ui id, which falls back to a positional `msg-<index>` for
  // messages without a transcript seq and so shifts when history is prepended.
  // It changes when a reply is appended. isRunning covers a reply still
  // streaming into that last message (createdAt is fixed at creation).
  const newestKey = useAuiState((s) => {
    const m = s.thread.messages;
    const last = m[m.length - 1];
    return last ? (last.createdAt?.getTime() ?? null) : null;
  });
  const isRunning = useAuiState((s) => s.thread.isRunning);

  const [nearBottom, setNearBottom] = useState(true);
  const seenKeyRef = useRef(newestKey);

  // Pure geometry for show/hide: counts as "following" within the same band as
  // the scroll lock (SCROLL_LOCK_FRACTION of the content height), so the pill is
  // hidden exactly while the lock is still pulling new content to the bottom.
  // Recompute on scroll and on resize of EITHER the content (a reply growing, or
  // history loading in, fires no scroll event) OR the viewport's own box -- the
  // composer expanding/collapsing (multi-row growth, the queued-draft chip,
  // attachments) shrinks the viewport's clientHeight with no scroll event, which
  // otherwise leaves this judgement stale and the pill flickers / "keeps missing".
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () =>
      setNearBottom(el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_LOCK_PX);
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    if (contentRef.current) ro.observe(contentRef.current);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [viewportRef, contentRef]);

  // While at the bottom, the newest message counts as seen.
  useEffect(() => {
    if (nearBottom) seenKeyRef.current = newestKey;
  }, [nearBottom, newestKey]);

  const visible = !nearBottom;
  // Reading back through history (newest message unchanged, nothing running) ->
  // "Scroll to end"; a reply appended or streaming below since we left the
  // bottom -> "New messages". The "seen" key is cleared above on return to the
  // bottom, so this latches until then.
  const hasNew = isRunning || newestKey !== seenKeyRef.current;

  return (
    // Always mounted so the pill can animate both in and out; visibility and
    // interactivity toggle by class. The springy easing gives the bounce.
    <div className="pointer-events-none absolute inset-x-0 bottom-full mb-2 flex justify-center z-20">
      <button
        type="button"
        onClick={onJump}
        aria-hidden={!visible}
        tabIndex={visible ? 0 : -1}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-lg ring-1 ring-black/5 hover:bg-primary/90 transition-[transform,opacity] duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1)]",
          visible
            ? "scale-100 opacity-100 translate-y-0 pointer-events-auto"
            : "scale-50 opacity-0 translate-y-1 pointer-events-none",
        )}
      >
        <ArrowDown className="h-3.5 w-3.5" />
        {hasNew ? "New messages" : "Scroll to end"}
      </button>
    </div>
  );
}

const Thread = ({
  welcomeMessage,
  composerExtra,
  placeholder,
  compact,
  squeezed,
  topRight,
  aboveComposer,
  onArtifactOpen,
  onWorkspaceOpen,
  onPreviewUrlOpen,
  onNewChat,
  artifactStreaming,
  centerOnEmpty,
  historyLoading,
  centerFooter,
  hiddenSystemNotices,
  onVoiceCall,
  voiceMode,
  onVoiceEnd,
  voiceSessionKey,
  agentName,
  onVoiceSessionCreated,
  onForkAtMessage,
  onDeleteMessage,
  onRewindToMessage,
  onReplayMessage,
  hideAttachments,
  hideVoiceCall,
}: ThreadProps) => {
  const { overrideHidden: sidebarHidden } = useSidebarCollapse();
  const isMobile = useIsMobile();
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);

  // Open reveal (see the settle-then-reveal effect below, after the viewport
  // refs are declared). Latched so it fires once on load and never replays on
  // streaming chunks, polls, or in-place reconciles; resets naturally because
  // the Thread remounts per session. Driven off the aui message count so it's
  // agnostic to chat type/surface. See `.chat-thread-reveal` in index.css.
  const messageCount = useAuiState((s) => s.thread.messages.length);
  const [threadRevealed, setThreadRevealed] = useState(false);

  // Delayed settle skeleton: only if the thread is still hidden 100ms after
  // content arrived (a genuinely slow settle). Fast loads -- now the norm since
  // the double-load is fixed -- never show it, so it can't flash or jump. When
  // it does show it fades in. Gated on messageCount>0 so empty sessions show
  // the "no messages" hint, not a skeleton.
  const [showSettleSkeleton, setShowSettleSkeleton] = useState(false);
  useEffect(() => {
    if (threadRevealed || messageCount === 0) { setShowSettleSkeleton(false); return; }
    const t = setTimeout(() => setShowSettleSkeleton(true), 100);
    return () => clearTimeout(t);
  }, [threadRevealed, messageCount]);

  // Arm the load-older sentinel only once the open settle has finished, plus
  // a beat. On open the viewport starts at the top before the pin lands, so a
  // sentinel mounted immediately reads as "at the start of history" and fires
  // a premature page fetch (and, on short chats, used to flash its spinner).
  // Thread remounts per session, so the latch resets with it.
  const [sentinelArmed, setSentinelArmed] = useState(false);
  useEffect(() => {
    if (!threadRevealed || sentinelArmed) return;
    const t = setTimeout(() => setSentinelArmed(true), 500);
    return () => clearTimeout(t);
  }, [threadRevealed, sentinelArmed]);

  // Memoise callbacks object so the context value is stable across renders.
  // The individual callbacks may change, but the context ref only updates
  // when they actually do -- avoiding message component remounts.
  const callbacks = useMemo<MessageCallbacks>(
    () => ({ onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen, onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage }),
    [onArtifactOpen, onWorkspaceOpen, onPreviewUrlOpen, onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage],
  );

  // Track whether the thread is empty (no messages) for centered layout.
  // Default to false when centerOnEmpty is off (active chat via URL) so the
  // composer doesn't flash to centred on remount/resize.
  // Voice mode drops out of the centred welcome immediately: starting a call
  // should land in the chat view (composer at the bottom, thread ready for
  // the live transcript) exactly like sending a first message.
  const [threadEmpty, setThreadEmpty] = useState(!!centerOnEmpty);
  const handleEmptyChange = useCallback((empty: boolean) => setThreadEmpty(empty), []);
  const centered = !!(centerOnEmpty && threadEmpty && !voiceMode);

  // Message window (progressive loading for large threads)
  const { hasOlder, loadOlder, adjustedScrollIndex } = useMessageWindow();

  // Single-loader skeleton signal: true until useChatSync's first history fetch
  // resolves. Drives the open skeleton now that SessionContext no longer does a
  // separate seed fetch (the `historyLoading` prop is kept as a fallback).
  const isLoadingHistory = useChatLoadingHistory();

  // When scrolling to a specific message, suppress the viewport's default
  // scroll-to-bottom behaviour so they don't fight each other.
  const hasScrollTarget = adjustedScrollIndex != null;
  const [scrollTargetDone, setScrollTargetDone] = useState(false);
  const suppressAutoScroll = hasScrollTarget && !scrollTargetDone;

  // Scroll-to-message: after messages render, find the Nth message and scroll + highlight it.
  const scrollAttempted = useRef<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // The agent-card slider (`aboveComposer`) sits in-flow above the composer, so
  // its height change (0 <-> N when cards appear/disappear) shrinks/grows the
  // viewport's clientHeight. The viewport's own observers watch its content, not
  // this sibling, so we re-pin to the bottom ourselves when the operator is
  // already pinned -- otherwise the newest message slides out of view as the
  // slider opens. `stickToBottomRef` is read off scroll position and is NOT
  // updated by a resize (no scroll event fires), so it still reflects the
  // pre-change state when the slider's ResizeObserver fires.
  const aboveComposerRef = useRef<HTMLDivElement>(null);
  // The scroll lock: true while there are <= SCROLL_LOCK_PX of content hidden
  // below the visible viewport (i.e. the operator is within that many px of the
  // bottom). Read off scroll position only (a resize fires no scroll event), so
  // on a resize it still reflects the pre-change state -- a growing composer or
  // slider never spuriously releases the lock.
  const stickToBottomRef = useRef(true);
  // A deliberate scroll-UP releases the lock at once, even inside the band:
  // otherwise the next streamed chunk re-pins and drags the operator back down
  // while they're trying to read up. The 300px band keeps a fast reply followed,
  // but it must not override the operator's own intent. A programmatic pin only
  // ever moves scrollTop DOWN (toward the bottom) and grows scrollHeight, so an
  // upward move with no shrink is unambiguously the operator. The release latches
  // until they're back at the very bottom (sending or tapping the pill both land
  // there and re-arm it).
  const lockReleasedRef = useRef(false);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    const dist = () => el.scrollHeight - el.scrollTop - el.clientHeight;
    const recompute = () => {
      stickToBottomRef.current = !lockReleasedRef.current && dist() <= SCROLL_LOCK_PX;
    };
    // The release must only fire for scrolls the OPERATOR made. The browser
    // moves scrollTop up on its own -- scroll anchoring compensating for
    // content changing shape above the fold (a reasoning card collapsing as
    // its reply streams grows the height NET, so the `shrank` guard misses
    // it), clamps after sibling resizes -- and one phantom "scroll-up" trips
    // the latch, after which every follow observer refuses to pin: the
    // "sent a message and it didn't stick" stranding. Track real input
    // (wheel, touch, scrollbar drag, scroll keys) and require it within the
    // release window. 1500ms covers touch momentum, which keeps firing
    // scroll events well after the last touchmove.
    let lastInputAt = 0;
    let scrollbarDrag = false;
    const markInput = () => { lastInputAt = Date.now(); };
    const userIntent = () => scrollbarDrag || Date.now() - lastInputAt < 1500;
    const onPointerDown = (e: PointerEvent) => {
      // Only a press on the scrollbar itself is scroll intent (target is the
      // viewport, offsetX past clientWidth = the scrollbar strip). Content
      // clicks must not open a release window.
      if (e.target === el && e.offsetX >= el.clientWidth) {
        scrollbarDrag = true;
        markInput();
      }
    };
    const onPointerUp = () => {
      if (scrollbarDrag) { scrollbarDrag = false; markInput(); }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) markInput();
    };
    const onScroll = () => {
      const top = el.scrollTop;
      const height = el.scrollHeight;
      // Content shrinking (a tool/reasoning card collapsing) clamps scrollTop down
      // and fires a scroll event -- not an operator scroll-up, so ignore it.
      const shrank = height < lastHeight;
      if (top < lastTop - 1 && !shrank && dist() > 2 && userIntent()) lockReleasedRef.current = true;
      else if (dist() <= 2) lockReleasedRef.current = false; // back at bottom -> re-arm
      lastTop = top;
      lastHeight = height;
      recompute();
    };
    // Wheel up is the operator's intent even before the scroll lands, so release a
    // frame earlier and stop the band re-pinning them mid-gesture.
    const onWheel = (e: WheelEvent) => {
      markInput();
      if (e.deltaY < 0 && dist() > 2) { lockReleasedRef.current = true; recompute(); }
    };
    recompute();
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    el.addEventListener("touchmove", markInput, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("touchmove", markInput);
      el.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  // Jump to the bottom -- fired by the composer on any send (click, Enter,
  // double-Enter-to-queue) and by the "scroll to end" pill. A single scrollTo
  // is NOT enough: at send time the new bubble hasn't laid out yet and the
  // agent-card slider's ~300ms height transition hasn't run, so scrollHeight is
  // read stale and the jump lands short of the true bottom. Landing short means
  // the release latch never re-arms (that needs the very bottom), so every
  // follow observer refuses to pin and the operator is stranded mid-thread.
  // Instead: re-arm the lock explicitly (send / pill-tap are unambiguous
  // intent), then hold the bottom across the settling frames -- the same rAF
  // tick-until-stable pattern as the settle-then-reveal pin -- and hand off to
  // the band follow once the height is quiet. A wheel-up during the hold
  // re-releases the latch and stops the loop at once, so it never fights a
  // fresh deliberate scroll-up.
  const scrollToBottom = useCallback(() => {
    lockReleasedRef.current = false;
    let stableFrames = 0;
    let lastH = -1;
    const start = Date.now();
    const tick = () => {
      const el = viewportRef.current;
      if (!el) return;
      if (lockReleasedRef.current) return; // operator scrolled up mid-hold
      el.scrollTop = el.scrollHeight;
      const h = el.scrollHeight;
      if (h === lastH) stableFrames += 1;
      else { stableFrames = 0; lastH = h; }
      // 3 stable frames = settled (the band follow takes over from here). The
      // 700ms cap outlasts the slider's 300ms transition but won't force-pin a
      // long-streaming reply indefinitely.
      if (stableFrames >= 3 || Date.now() - start > 700) return;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, []);

  // The streaming follow. assistant-ui's autoScroll only re-pins within 1px of
  // the bottom, so a fast reply outruns it and strands you short. While the lock
  // is engaged (stickToBottomRef -- within SCROLL_LOCK_PX of the bottom), re-pin
  // to the bottom on every content growth: streamed tokens, late
  // images, an appended message. Scrolling up past the band releases the lock;
  // the send jump and the "scroll to end" pill drop you back into it. Growth at
  // the TOP (loading older history) only happens once you've scrolled up out of
  // the band, so the lock is already off and this leaves it alone.
  useEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const slot = aboveComposerRef.current;
    if (!slot || !viewportRef.current) return;
    let lastH = slot.offsetHeight;
    const ro = new ResizeObserver(() => {
      const h = slot.offsetHeight;
      if (h === lastH) return;
      lastH = h;
      if (!stickToBottomRef.current) return;
      // Hold the bottom across the ~300ms height transition (same rAF-pin
      // pattern as the settle / on-user-send loops).
      const start = Date.now();
      const tick = () => {
        const el = viewportRef.current;
        if (!el) return;
        el.scrollTop = el.scrollHeight;
        if (Date.now() - start < 360) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    ro.observe(slot);
    return () => ro.disconnect();
  }, []);

  // The composer itself expands and collapses as the operator types -- multi-row
  // growth, the queued-draft chip, attachment thumbnails. Like the slider above,
  // it's a sibling below the viewport, so its growth shrinks the viewport's
  // clientHeight with no scroll event and assistant-ui's content-only observers
  // never re-pin -- the newest message slides up out of view and the "near
  // bottom" lock is lost. Watch the viewport's own box: when it resizes while we
  // were pinned, hold the bottom. Instant (the operator is mid-type; there's no
  // settle animation to chase, unlike the slider's 300ms height transition).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let lastH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight;
      if (h === lastH) return;
      lastH = h;
      if (stickToBottomRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Settle-then-reveal: once content first appears, keep the thread hidden
  // (opacity-0) and pinned to the bottom until its height stops changing, then
  // fade it in. This hides the load-time scroll/height churn -- late content
  // growth (images, markdown, the compaction summary) re-pinning the bottom,
  // and the dev-only StrictMode double seed/fetch -- so the operator never sees
  // the "shows an earlier part, then jumps to the end" flash or the scrollbar
  // jumping. A scroll target (search deep-link) reveals immediately without
  // force-pinning, so it doesn't fight the scroll-to-message.
  useEffect(() => {
    if (threadRevealed || messageCount === 0) return;
    if (suppressAutoScroll) { setThreadRevealed(true); return; }
    let raf = 0;
    let stableFrames = 0;
    let lastH = -1;
    const start = Date.now();
    const tick = () => {
      const el = viewportRef.current;
      if (!el) { setThreadRevealed(true); return; }
      el.scrollTop = el.scrollHeight; // hold at the bottom while settling
      const h = el.scrollHeight;
      if (h === lastH) stableFrames += 1;
      else { stableFrames = 0; lastH = h; }
      // Reveal once height has held for a few frames, or after a safety cap so
      // a never-quiet thread (e.g. actively streaming) still shows promptly.
      if (stableFrames >= 3 || Date.now() - start > 450) { setThreadRevealed(true); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [messageCount, threadRevealed, suppressAutoScroll]);

  useEffect(() => {
    if (adjustedScrollIndex == null || adjustedScrollIndex === scrollAttempted.current) return;
    let attempts = 0;
    const tryScroll = () => {
      const viewport = viewportRef.current;
      if (!viewport) { if (attempts < 20) { attempts++; setTimeout(tryScroll, 300); } return; }
      const msgs = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
      if (adjustedScrollIndex < msgs.length) {
        scrollAttempted.current = adjustedScrollIndex;
        const target = msgs[adjustedScrollIndex];
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("search-highlight-msg");
        setTimeout(() => target.classList.remove("search-highlight-msg"), 3000);
        // Re-enable auto-scroll after the smooth scroll completes
        setTimeout(() => setScrollTargetDone(true), 600);
      } else if (attempts < 20) {
        attempts++;
        setTimeout(tryScroll, 300);
      }
    };
    tryScroll();
  }, [adjustedScrollIndex]);

  // --- Load-older scroll anchoring ---
  // When older messages prepend (a local window widen OR a fetched older page),
  // the viewport grows at the TOP. Without compensation the user is left pinned
  // at the top sentinel -- which looks like a fresh spinner starting and keeps
  // re-triggering the loader. Capture the scroll position the moment load-older
  // fires, then once the content grows push scrollTop down by the inserted
  // height so the user stays on the message they were reading and the new text
  // appears above them. Gated on a pending flag so streaming replies at the
  // bottom are never compensated.
  const anchorPendingRef = useRef(false);
  const anchorScrollHeightRef = useRef(0);
  const anchorScrollTopRef = useRef(0);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // In-flight flag for the floating "loading older" chip. Local window widens
  // resolve immediately, so with the chip's 300ms CSS reveal delay only a
  // genuinely slow server page ever paints it.
  const [loadingOlder, setLoadingOlder] = useState(false);
  const anchoredLoadOlder = useCallback(() => {
    const el = viewportRef.current;
    if (el) {
      anchorScrollHeightRef.current = el.scrollHeight;
      anchorScrollTopRef.current = el.scrollTop;
      anchorPendingRef.current = true;
      // Safety: if nothing grows (already at the start of history), drop the
      // anchor so a later streaming reply isn't wrongly compensated.
      if (anchorTimerRef.current) clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = setTimeout(() => { anchorPendingRef.current = false; }, 1500);
    }
    setLoadingOlder(true);
    void loadOlder().finally(() => setLoadingOlder(false));
  }, [loadOlder]);

  useEffect(() => {
    const content = contentRef.current;
    const el = viewportRef.current;
    if (!content || !el) return;
    const ro = new ResizeObserver(() => {
      if (!anchorPendingRef.current) return;
      const grewBy = el.scrollHeight - anchorScrollHeightRef.current;
      if (grewBy > 0) {
        el.scrollTop = anchorScrollTopRef.current + grewBy;
        anchorPendingRef.current = false;
        if (anchorTimerRef.current) { clearTimeout(anchorTimerRef.current); anchorTimerRef.current = null; }
      }
    });
    ro.observe(content);
    return () => { ro.disconnect(); if (anchorTimerRef.current) clearTimeout(anchorTimerRef.current); };
  }, []);

  return (
    <ArtifactStreamingContext.Provider value={!!artifactStreaming}>
    <MessageCallbacksContext.Provider value={callbacks}>
    <CompactLayoutContext.Provider value={!!squeezed}>
    <HiddenSystemNoticesContext.Provider value={hiddenSystemNotices ?? NO_HIDDEN_NOTICES}>
    <NowProvider>
    <ThreadPrimitive.Root className="flex flex-col h-full">
    <ComposerPrimitive.AttachmentDropzone className="dropzone-mesh flex flex-col flex-1 min-h-0 relative justify-center border-2 border-transparent data-[dragging]:border-dashed data-[dragging]:border-primary/40 transition-colors">
      {topRight != null && (
        // Floats over the top-right of the chat. pointer-events-none so the
        // wrapper never absorbs clicks meant for the chat behind it -- only the
        // button inside (pointer-events-auto) is clickable.
        <div className="pointer-events-none absolute top-2 right-3 z-20 flex items-center gap-2">
          {topRight}
        </div>
      )}
      {/* Settle skeleton -- only for a slow settle (>100ms), faded in, absolute
          so it never affects layout. The content underneath is already laid out
          at opacity 0; this just covers the brief hidden window without a jump. */}
      {!centered && messageCount > 0 && !threadRevealed && showSettleSkeleton && (
        <div className="absolute inset-x-0 top-12 bottom-24 z-[5] overflow-hidden pointer-events-none animate-[fade-in-soft_100ms_ease-out_both]" aria-hidden>
          <ChatSkeleton />
        </div>
      )}
      {/* Floating load-older feedback: absolute so it can never move the
          thread, CSS-delayed 300ms so fast page fetches never paint it. */}
      {loadingOlder && (
        <div className="pointer-events-none absolute inset-x-0 top-3 z-[5] flex justify-center animate-[fade-in-soft_150ms_ease-out_300ms_both]" aria-hidden>
          <span className="flex items-center gap-2 rounded-full border border-border bg-background/90 px-3 py-1.5 shadow-sm">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
            <span className="text-xs text-muted-foreground">Loading older messages</span>
          </span>
        </div>
      )}
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        className={cn(
          // overflow-anchor:none -- the follow system owns scrollTop. Native
          // scroll anchoring adjusts it upward when content reshapes above
          // the fold (reasoning card collapse mid-stream), which reads as an
          // operator scroll-up to the release latch. Load-older prepends do
          // their own manual compensation (anchoredLoadOlder), so nothing
          // here relies on the native behaviour.
          "scrollbar-thin flex flex-col min-h-0 transition-all duration-300 ease-out [overflow-anchor:none]",
          // `scrollbar-gutter: stable both-edges` reserves a scrollbar-width gutter
          // on BOTH sides (keeps the centered desktop column symmetric). On mobile
          // that wastes ~15px on the left for nothing, so drop it there -- the
          // overlay scrollbar takes no space and the stream sits ~4px from the edge.
          centered
            ? "p-0 [scrollbar-gutter:stable_both-edges]"
            : squeezed
              ? "py-4 px-1 overflow-x-hidden [scrollbar-gutter:stable_both-edges]"
              : compact
                ? "py-4 px-1"
                : "p-4 [scrollbar-gutter:stable_both-edges]",
        )}
        style={{ flexGrow: centered ? 0 : 1 }}
        autoScroll={!suppressAutoScroll}
        scrollToBottomOnInitialize={!suppressAutoScroll}
        scrollToBottomOnRunStart={false}
      >
        <ThreadPrimitive.Empty>
          <EmptyStateTracker onChange={handleEmptyChange} />
          {/* During a voice call the orb is the surface -- no welcome cards,
              no skeleton behind it; the live transcript fills the thread as
              turns sync in. Otherwise: an opened session (has a key, not the
              centred /chat landing) shows the skeleton only while we're still
              fetching its history or a run is in flight. Once the fetch
              confirms the session is empty, drop to a quiet "no messages"
              hint -- not the homepage welcome -- so it doesn't read as "still
              loading" forever. The centred landing and other no-key surfaces
              keep their welcome message. */}
          {voiceMode ? null : !centered && voiceSessionKey ? (
            historyLoading || isLoadingHistory || threadIsRunning ? (
              <ChatSkeleton />
            ) : (
              emptySessionHint
            )
          ) : (
            welcomeMessage ?? emptySessionHint
          )}
        </ThreadPrimitive.Empty>
        <div ref={contentRef} className={cn("space-y-4 w-full min-w-0", (compact || squeezed) ? "" : "max-w-[720px] mx-auto", centered ? "hidden" : (threadRevealed ? "chat-thread-reveal" : "opacity-0"))}>

        <LoadOlderSentinel loadOlder={anchoredLoadOlder} rootRef={viewportRef} enabled={hasOlder && sentinelArmed} />
        <ThreadPrimitive.Messages
          components={{
            UserMessage: BounceUserMessage,
            AssistantMessage: BounceAssistantMessage,
            SystemMessage,
          }}
        />
        {!compact && !sidebarHidden && <div className="shrink-0" style={{ height: voiceMode ? 90 : 16, transition: "height 400ms ease-in-out" }} />}
        </div>
      </ThreadPrimitive.Viewport>

      <div className="absolute left-0 right-0 pointer-events-none z-0" style={{ bottom: isMobile ? "calc(env(safe-area-inset-bottom, 0px) + 16px)" : "env(safe-area-inset-bottom, 0px)", height: "200px" }}>
        <FlowingRope active={threadIsRunning} />
      </div>
      <div className="relative">
        <ScrollToBottomPill viewportRef={viewportRef} contentRef={contentRef} onJump={scrollToBottom} />
        {aboveComposer != null && (
          // Match the composer's width + position exactly (same flat/compact/
          // centred-max-width logic as composer.tsx) so the agent bar lines up
          // with the chat input.
          <div
            ref={aboveComposerRef}
            className={cn(
              sidebarHidden || squeezed || isMobile
                ? "px-0 w-full"
                : compact
                  ? "px-1 w-full"
                  : "px-3 w-full max-w-[795px] mx-auto",
            )}
          >
            {aboveComposer}
          </div>
        )}
        {/* homeQuickActions gates the mobile quick-action row on the NEW-CHAT
            LANDING -- the keyless surface, same signal that shows the welcome
            hero. NOT `centered`: that's forced off on mobile (Index passes
            centerOnEmpty={...&& !isMobile}) so the phone uses the top-aligned
            layout, which would hide the row exactly where we want it. */}
        <Composer extra={composerExtra} placeholder={placeholder} compact={compact} started={messageCount > 0} minRows={centered ? 2 : 1} onNewChat={onNewChat} onVoiceCall={onVoiceCall} voiceMode={voiceMode} onVoiceEnd={onVoiceEnd} hideAttachments={hideAttachments} hideVoiceCall={hideVoiceCall} onSend={scrollToBottom} homeQuickActions={!voiceSessionKey} />
      </div>
      {centered && centerFooter}

      {/* Voice orb -- absolute overlay, animates up from below. On phones
          the orb scales down to ~50vw (capped at 140px) so it doesn't
          dominate the screen, and the lift above the bottom-tab nav is
          larger so it isn't tucked under the tab icons. */}
      {voiceMode && (
        <div
          className="absolute left-0 right-0 flex items-center justify-center z-40 pointer-events-none animate-[voice-orb-in_400ms_ease-out_both]"
          style={{
            bottom: isMobile
              ? "calc(80px + env(safe-area-inset-bottom, 0px))"
              : "calc(0.75rem + env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div className="pointer-events-auto">
            <VoiceOrb
              size={isMobile ? Math.min(140, Math.round(window.innerWidth * 0.5)) : 200}
              autoStart
              onDisconnected={onVoiceEnd}
              statusRight
              sessionKey={voiceSessionKey}
              agentId={agentName}
              onSessionCreated={onVoiceSessionCreated}
              // Already-in-progress chat -> voice-bot greets with a short
              // "Listening." instead of the full connection line.
              resumed={messageCount > 0}
            />
          </div>
        </div>
      )}
    </ComposerPrimitive.AttachmentDropzone>
    </ThreadPrimitive.Root>
    </NowProvider>
    </HiddenSystemNoticesContext.Provider>
    </CompactLayoutContext.Provider>
    </MessageCallbacksContext.Provider>
    </ArtifactStreamingContext.Provider>
  );
};

export default Thread;
