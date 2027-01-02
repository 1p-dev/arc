// The Thread shell: viewport, progressive message-window loading, empty/centred
// states, the message list, and the composer + voice orb. Wires the message
// callbacks and streaming flags into context for the message components.

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
import type { BlankChatDraftSnapshot } from "@/lib/blank-chat-project-switch";
import { ThreadPrimitive, ComposerPrimitive } from "@assistant-ui/react";
import { chatDebug } from "@/lib/chat-debug";
import { useAuiState } from "@assistant-ui/store";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowDown, ArrowUp, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useNow } from "@/hooks/useNow";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { OverlayScrollbar } from "@/components/OverlayScrollbar";
import { OpenedChatLoadingState } from "@/components/chat/OpenedChatLoadingState";
import { useThreadReveal } from "./useThreadReveal";
import { CompactionDivider } from "@/components/chat/CompactionDivider";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { usePresentation } from "@/contexts/PresentationContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSurface } from "@/hooks/use-surface";
import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { createPortal, flushSync } from "react-dom";
import { usePhoneLaneSlot } from "@/components/shell/phone-lane";
import { ThreadRibbonBand } from "./RibbonBand";
import { workingAnimationActive } from "./working-animation-active";
import { useChatAgentIsRemote, useMessageWindow, useChatComposer, useChatHistoryState, useChatIsCompacting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { RemoteReplyWaitingLine } from "@/components/chat/RemoteReplyWaitingLine";
import { StuckReplyLine } from "@/components/chat/StuckReplyLine";
import { DamagedChatCard } from "./DamagedChatCard";
import { CacheNoticeLine } from "@/components/chat/CacheNoticeLine";
import { ChatWaitingForResetLine, useChatCooldownWait } from "@/components/chat/WaitingForResetNotice";
import { WakeCardSlot } from "@/components/sharing/WakeCardSlot";
import { chatRoute } from "@/components/assistant-ui/entry-navigation";
import {
  findLatestTodoCallRenderKeys,
  joinTodoCallRenderKeys,
  splitTodoCallRenderKeys,
} from "@/components/chat/todo-visibility";
import { cardActionSession, CardActionSessionContext, CompactLayoutContext, HiddenSystemNoticesContext, HomeNoticesSlotContext, HomeQuickActionsSlotContext, LatestTodoCallsContext, MessageCallbacksContext, NowContext, WaitingCardContext, type MessageCallbacks,
  CurrentReplyContext,
  ComposerSheetContext,
  ENTRY_SHEET_COLUMN_CLASS,
  ENTRY_SHEET_PAGE_COLUMN_CLASS,
  OutboardAvatarsContext,
  ThreadScrollControllerContext,
  hasOutboardAvatarRoom,
  offeredTranscriptActions,
  type ThreadScrollController,
} from "./contexts";
import { findWaitingCard } from "./waiting-card";
import { MIN_HOME_NOTICE_ROOM_PX, useRoomAboveTranscript } from "./home-notices-slot";
import type { PreviewUrlOpenTarget, WorkspaceOpenTarget } from "./markdown";
import { Composer } from "./composer";
import { QueuedMessagesPanel } from "./queued-messages";
import { ChatControlsDock } from "./ChatControlsDock";
import { ChatControlsDockContext, useRoomForChatStrip, type ChatControlsPlacement } from "./chat-controls-placement";
import { LiveTelephoneCallBanner } from "@/components/chat/TelephoneCallCard";
import { UserMessage } from "./UserMessage";
import { AssistantMessage } from "./AssistantMessage";
import { TeamChatFold, TeamChatRunsProvider } from "@/components/chat/TeamChatRuns";
import { InlineSystemTimeline, SystemMessage } from "./SystemMessage";
import { ThreadMessageList, type ThreadRowComponents } from "./ThreadMessageList";
import { WaitingApprovalCards } from "@/components/chat/WaitingApprovalCards";
import { PinnedPermissionsContext } from "@/components/permissions/PermissionRequestCard";
import { WaitingPermissionCards } from "@/components/permissions/WaitingPermissionCards";
import { usePendingPermissionRequests } from "@/gateway/permissionRequests";
import {
  attachThreadNavigationGestureForwarding,
  captureThreadReaderAnchor,
  deriveThreadNavigationVisibility,
  findCurrentAssistantReplyId,
  findLatestOperatorMessageId,
  findThreadMessageElement,
  forwardThreadNavigationScroll,
  getThreadReaderAnchorAdjustment,
  getThreadMessageScrollTop,
  reconcileCompletedThreadNavigationKey,
  renewThreadReaderAnchor,
  scheduleThreadMessageCentering,
  scheduleThreadNavigationTargetLookup,
  shiftThreadReaderAnchor,
  updateThreadNewMessageCounter,
  type ThreadNewMessageCounter,
  type ThreadReaderAnchor,
  type ThreadNavigationVisibility,
} from "./thread-navigation";
import { createBlockGrowthTracker, createBottomSpacer, createFollowSkip, holdsReplyStart } from "./reply-start-hold";
import { createThreadLanding } from "./thread-landing";
import { isReplyWrittenDown, listEndKeyOf, PrependAnchorHold, settlePrependHold } from "./prepend-anchor";
import { registerScrollerHold } from "@/lib/keep-in-place";
import { registerGhostLayer } from "@/lib/leaving-ghost";
import { hasSelfMoves, ownGrowth } from "@/lib/self-moving-height";
import { moveLeft } from "./glide-spring";
import { GLIDE_IGNORE } from "./glide-units";
import { createPointerHold, type PointerHold } from "./pointer-hold";
import { createRowGlide, type RowGlide } from "./row-glide";
import { VoiceSetupCard } from "@/components/voice/VoiceSetupCard";
import type { VoiceSetupNeed } from "@/components/voice/voiceRepairRequest";

// The orb and the voice client it carries load the first time voice mode starts, not with every chat.
const VoiceOrb = lazyWithRetry(() => import("@/components/voice/VoiceOrb"));

/** Keep the folded system timeline as a DOM sibling of the message bubble so
 * it occupies the same visual position as the former standalone system row.
 * The bubble goes through `TeamChatFold`, which draws a run of messages
 * between agents as the operator's display setting says; the timeline is not
 * team traffic and always shows. */
function UserMessageRow() {
  return (
    <>
      <InlineSystemTimeline placement="before" />
      <TeamChatFold>
        <UserMessage />
      </TeamChatFold>
      <InlineSystemTimeline />
    </>
  );
}

function AssistantMessageRow() {
  return (
    <>
      <TeamChatFold>
        <AssistantMessage />
      </TeamChatFold>
      <InlineSystemTimeline />
    </>
  );
}

/** The thread's row components, at module level so the keyed list never sees a new set (ThreadMessageList.tsx). */
const THREAD_ROWS: ThreadRowComponents = {
  UserMessage: UserMessageRow,
  AssistantMessage: AssistantMessageRow,
  SystemMessage,
};

/**
 * Older rows come in above the reader without moving what is on screen (prepend-anchor.tsx). Its own subscription
 * to the list, so the hold updates in the same commit as the rows and the Thread does not re-render for it. It
 * renders nothing; the hold reads the messages only when the list changed at its top.
 */
function PrependAnchorKeeper({
  viewportRef,
  topRoomRef,
  active,
  makeRoom,
  onHeld,
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  topRoomRef: RefObject<HTMLDivElement | null>;
  active: () => boolean;
  makeRoom: (px: number) => void;
  onHeld: (scrollTop: number | null, again: () => number | null) => void;
}) {
  const messages = useAuiState((s) => s.thread.messages);
  return <PrependAnchorHold messages={messages} viewportRef={viewportRef} topRoomRef={topRoomRef} active={active} makeRoom={makeRoom} onHeld={onHeld} />;
}

// How close to the bottom (in px) keeps the thread auto-following new content.
// assistant-ui's own autoScroll only re-pins within 1px of the bottom (far too
// strict -- it lets go the moment a streamed chunk lands or you nudge up), so we
// run our own lock at this distance. Bump it up to make the lock stickier; drop
// it to let go sooner.
const SCROLL_LOCK_PX = 300;

/** How long after a chat shows its late cards still count as opening it (useThreadReveal.ts waits for them 1.5 s at most). */
const OPENING_MS = 2000;

// The room a phone's thread keeps under its last message (DECISIONS 97). The
// "Start of reply" and jump pills (ThreadNavigationPills) float 8 px (mb-2)
// above the composer and stand 30 px tall (py-1.5, a 16 px line, a 1 px
// border), so they cover the viewport's bottom 38 px; 48 px leaves the last
// footer 10 px clear of them when the thread rests at its end. Kept whether or
// not a pill shows, so the end never moves when one springs in.
const THREAD_PILL_ROOM_CLASS = "pb-12";

// How the jump pills come and go: by transform and opacity only, never their
// size, padding or border (private-repo/1p/plans/panels/ B7). The transform keeps its
// overshoot, the bounce; opacity eases out without one. Under reduced motion
// only the opacity changes: a hidden pill keeps its shown scale and place, and
// a move between the centre and its side beside the other pill is instant.
const THREAD_PILL_MOTION =
  "transition-[transform,opacity] duration-300 [transition-timing-function:cubic-bezier(0.34,1.56,0.64,1),cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-opacity";
const THREAD_PILL_SHOWN = "scale-100 opacity-100 translate-y-0 pointer-events-auto";
const THREAD_PILL_HIDDEN =
  "scale-50 opacity-0 translate-y-1 pointer-events-none motion-reduce:scale-100 motion-reduce:translate-y-0";

/** Reports mount/unmount so the parent can track whether the thread is empty. */
function EmptyStateTracker({ onChange }: { onChange: (empty: boolean) => void }) {
  useEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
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

/** Calm terminal state when an opened chat has been deleted or moved to Trash
 *  and `chat.history.page` returned `session_not_found`. */
const missingSessionHint = (
  <div className="flex items-center justify-center h-full" role="status">
    <div className="text-center space-y-2">
      <p className="text-sm text-muted-foreground">This chat is no longer available.</p>
      <p className="text-xs text-muted-foreground/60">It may have been deleted or moved to Trash.</p>
    </div>
  </div>
);

const readOnlyEmptySessionHint = (
  <div className="flex h-full items-center justify-center">
    <p className="text-sm text-muted-foreground">This sleep session has no messages.</p>
  </div>
);

function EntryNavigationNotice({
  navigation,
  targetMissing,
}: {
  navigation: ReturnType<typeof useMessageWindow>["entryNavigation"];
  targetMissing: boolean;
}) {
  const { sessionKey } = useChatComposer();
  if (navigation.state === "idle" || (navigation.state === "found" && !targetMissing)) {
    return null;
  }
  if (navigation.state === "loading") {
    return (
      <div className="mx-auto flex w-full max-w-[720px] items-center gap-2 px-4 pt-3 text-xs text-muted-foreground" role="status">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Finding this message…
      </div>
    );
  }

  let title = "Message unavailable";
  let description = "This message is no longer present in the chat.";
  if (navigation.state === "unindexed" || targetMissing) {
    title = "Message not indexed";
    description = targetMissing
      ? "The transcript entry was found, but it cannot be displayed in this chat."
      : "This transcript entry could not be resolved from the current history index.";
  } else if (navigation.state === "gone" && navigation.reason === "legacy_message_index") {
    description = "This old link used a message position that is no longer safe. Search for the message again to create an exact link.";
  } else if (navigation.state === "gone" && navigation.reason === "invalid_timestamp") {
    description = "This link has an invalid message timestamp, so it cannot be matched safely.";
  } else if (navigation.state === "summarised") {
    title = "Message summarised";
    description = "This message is inside an earlier part of the chat that was summarised during compaction.";
  }

  return (
    <div className="mx-auto w-full max-w-[720px] px-4 pt-3">
      <Alert>
        <AlertCircle aria-hidden="true" />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{description}</AlertDescription>
        {navigation.state === "summarised" && (
          <div className="mt-3">
            <CompactionDivider
              key={JSON.stringify([
                navigation.compaction.operationId,
                navigation.compaction.compactionEntryId,
              ])}
              entryId={navigation.compaction.compactionEntryId}
              operationId={navigation.compaction.operationId}
              initiallyExpanded
            />
            <Link
              className="mt-2 inline-flex text-xs font-medium text-primary underline-offset-4 hover:underline"
              to={chatRoute(sessionKey, {
                entryId: navigation.compaction.compactionEntryId,
              })}
            >
              Go to compaction
            </Link>
          </div>
        )}
      </Alert>
    </div>
  );
}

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
  /** With `squeezed`: which side of this chat the tabs are on (lib/panels-side.ts). On the left the status corner sits
   *  over this narrow column's top right, so its band keeps the corner's width clear on the right. Right is the default. */
  tabsSide?: "left" | "right";
  /** The conversation's top-left corner: in a chat, its own controls (ChatHeaderControls), whose Share and Chat
   *  settings gear stand in a strip beside the input where the thread has room (ChatControlsDockContext). */
  topLeft?: ReactNode;
  topRight?: ReactNode;
  /** Keep the transcript scrollable without showing its persistent scrollbar. */
  hideScrollbar?: boolean;
  /** Reports whether the transcript is scrolled away from its top, i.e. whether
   *  content is currently passing under whatever chrome sits above it. Hosts use
   *  it to show that chrome's separator only when it is separating something --
   *  the site-assist panel's title-bar shadow and top fade. Thread owns the
   *  scroll viewport, so only Thread can answer this. */
  onScrolledChange?: (scrolled: boolean) => void;
  /** Bump to pin the transcript to the bottom. For a send the host makes on the
   *  operator's behalf -- an assist prompt button -- which never passes through
   *  the composer and so never reaches the composer's own scroll. */
  scrollToBottomSignal?: number;
  /** Show an existing transcript without exposing any action that changes it. */
  readOnly?: boolean;
  /** Rendered inside the read-only footer note in place of the default Engram
   *  sleep text. The page that decides a chat is read-only knows WHY, so it
   *  supplies the wording (and any action, e.g. a link back to the parent
   *  chat); absent, the Engram default keeps existing behaviour unchanged. */
  readOnlyNotice?: ReactNode;
  /** Drawn in place of every empty-thread hint ("No messages yet", the read-only one) when set; `null` draws nothing.
   *  A view that is not a chat session (an Inbox entry) has no use for a chat's empty state. Absent, nothing changes. */
  emptyNotice?: ReactNode;
  /** Rendered in-flow directly above the composer (the agent avatar strip, AgentSlider). Its
   *  height changes (0 <-> N as cards appear/disappear) push the chat content
   *  up; the viewport is re-pinned to the bottom across the change when the
   *  operator is already at the bottom. */
  aboveComposer?: ReactNode;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Called when the user clicks a `preview-url://...` markdown link --
   *  opens the given external URL in the wide/standard preview pane. */
  onPreviewUrlOpen?: (target: PreviewUrlOpenTarget) => void;
  /** Called when the user clicks a picture the chat already has a URL for.
   *  Set by the Sidekick side panel, which shows it in its own overlay;
   *  undefined everywhere else, where the picture is not clickable. */
  onImagePreviewOpen?: (target: { url: string; fileName?: string }) => void;
  onNewChat?: () => void;
  /** When true, vertically centre the composer when the thread has no messages. */
  centerOnEmpty?: boolean;
  /** True while the session's history is still being fetched. Gates the opened
   *  chat loader, then drops to a quiet empty state if history is confirmed empty. */
  historyLoading?: boolean;
  /** Route-level start time so the one-second loader delay survives remounts. */
  historyLoadingStartedAt?: number;
  /** Content rendered below the composer when centered (e.g. a chat-history link). */
  centerFooter?: ReactNode;
  /** Left-hand line below the composer while the thread is still blank (e.g. new-chat project picker). */
  composerBelowLeading?: ReactNode;
  /** Monotonic key bumped when the new-chat project line switches projects, so live text and attachments stay. */
  composerDraftSwitchKey?: number;
  /** Carry-over snapshot for text and files when an agent-fallback remount occurs on a project-line switch. */
  composerDraftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
  /** Getter registered by the mounted composer so the page can snapshot live text and attachments before remount. */
  composerLiveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
  /** The page's footnote to the composer, drawn on the right of the row below
   *  it and only while centered (the new-chat page's "LLM only"). */
  composerFootnote?: ReactNode;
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
  /** Hide Speak Back controls in the composer and voice recorder. */
  hideSpeakBack?: boolean;
  hideVoiceMessage?: boolean;
  /** Hide the voice call (AudioLines) button in the composer. */
  hideVoiceCall?: boolean;
  /** Hide the composer's model picker, model notices, account pool chip and context gauge (an Inbox entry, whose reply runs in the
   *  entry's own reply session, has none to set). */
  hideModelControls?: boolean;
  /** No new-chat quick actions (Photo, Dictate) on an empty thread: an Inbox entry is not a new chat. */
  hideQuickActions?: boolean;
  /** Drawn at the top of the transcript, above the first message, and scrolled with it (an Inbox entry's header). */
  leading?: ReactNode;
  /** Open at the top instead of the newest message (an Inbox entry: its card leads, and is what is read first). The
   *  newest rows are followed only once the reader is at the end. */
  openAtTop?: boolean;
  /** An Inbox entry (its content in `emptyNotice` and `leading`): the reply box takes the entry's column as a plain
   *  field (ComposerSheetContext); the avatars stay in their rows, inside the entry's column. Absent, every chat's
   *  composer and avatars are as they were. */
  entrySheet?: boolean;
  /** Alignment of the entry's column on desktop: left-aligned in the page pane, or centred in the modal. */
  entryAlign?: "left" | "center";
}

// Auto-loading sentinel -- triggers loadOlder when visible for 100ms, or at
// once when `eager` (a thread whose top is already on screen).
function LoadOlderSentinel({
  loadOlder,
  rootRef,
  enabled,
  eager = false,
}: {
  loadOlder: () => Promise<boolean>;
  rootRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  eager?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  useEffect(() => {
    if (!enabled) return;
    const el = ref.current;
    if (!el) return;
    const root = rootRef?.current ?? null;
    // Start fetching before the operator reaches the boundary. Two viewport
    // heights leaves enough time for the request and prepend layout to settle.
    const pageMargin = root && root.clientHeight > 0
      ? Math.round(root.clientHeight * 2)
      : 1600;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let loading = false;
    let disposed = false;

    const isWithinPrefetchZone = () => {
      const sentinelRect = el.getBoundingClientRect();
      const rootRect = root?.getBoundingClientRect();
      const top = (rootRect?.top ?? 0) - pageMargin;
      const bottom = rootRect?.bottom ?? window.innerHeight;
      return sentinelRect.bottom >= top && sentinelRect.top <= bottom;
    };

    const afterLayout = () => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });

    const schedule = () => {
      if (disposed || loading || timer || !isWithinPrefetchZone()) return;
      timer = setTimeout(async () => {
        timer = null;
        if (disposed || loading || !isWithinPrefetchZone()) return;
        loading = true;
        let progressed = false;
        try {
          progressed = await loadOlderRef.current();
        } catch {
          return;
        } finally {
          loading = false;
        }
        if (disposed || !progressed) return;

        // A compact tool-call batch can add many transcript records without
        // moving the sentinel out of range. Re-measure after React and layout
        // settle, then keep paging until there is enough visual history above.
        await afterLayout();
        schedule();
      }, eager ? 0 : 100);
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          schedule();
        } else if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
      { root, rootMargin: `${pageMargin}px 0px 0px 0px`, threshold: 0 },
    );
    observer.observe(el);
    return () => {
      disposed = true;
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [rootRef, enabled, eager]);

  return <div ref={ref} className="w-full h-px" aria-hidden />;
}

/** Hosts the single relative-time ticker. Isolated in its own component so the
 *  30s tick re-renders only the NowContext consumers (the timestamp leaves),
 *  not the whole Thread -- `children` keeps a stable reference across ticks. */
function NowProvider({ children }: { children: ReactNode }) {
  const now = useNow();
  return <NowContext.Provider value={now}>{children}</NowContext.Provider>;
}

/** Contextual thread navigation above the composer. "Start of reply" appears
 *  only while the operator is part-way through the latest long assistant
 *  reply. The existing jump-to-bottom control appears whenever they are clear
 *  of the bottom. Both are driven by viewport geometry, not assistant-ui
 *  internals. */
function ThreadNavigationPills({
  viewportRef,
  contentRef,
  glideRef,
  latestAssistantMessageId,
  historyKey,
  totalMessageCount,
  onJumpToBottom,
  onJumpToReplyStart,
  onScrollGesture,
}: {
  viewportRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  glideRef: RefObject<RowGlide | null>;
  latestAssistantMessageId: string | null;
  historyKey: string;
  totalMessageCount: number;
  /** Shared engage-and-hold jump (same as the composer's on-send scroll): a
   *  plain one-shot scrollTo lands short while content is still settling and
   *  strands the operator above the bottom with the latch stuck released. */
  onJumpToBottom: () => void;
  onJumpToReplyStart: () => void;
  onScrollGesture: (deltaY: number) => boolean;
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

  const [visibility, setVisibility] = useState<ThreadNavigationVisibility>({
    nearBottom: true,
    startOfReplyVisible: false,
  });
  const [newMessageCounter, setNewMessageCounter] = useState<ThreadNewMessageCounter>(() => ({
    historyKey,
    newestKey,
    totalMessageCount,
    count: 0,
  }));
  const controlsRef = useRef<HTMLDivElement>(null);

  // These controls sit beside, rather than inside, the scroll viewport. Native
  // wheel/touch gestures therefore have no scrollable ancestor to reach while
  // a button is hovered. Forward only the gesture; clicks and keyboard input
  // remain ordinary button interactions.
  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    return attachThreadNavigationGestureForwarding({
      controls,
      getViewport: () => viewportRef.current,
      onScrollGesture,
    });
  }, [onScrollGesture, viewportRef]);

  // Recompute on scroll and on resize of EITHER the content (a reply growing, or
  // history loading in, fires no scroll event) OR the viewport's own box. Keep
  // only the two derived booleans in React state so routine scroll events that
  // do not cross a visibility boundary do not trigger a render.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let replyElement = latestAssistantMessageId
      ? findThreadMessageElement(el, latestAssistantMessageId)
      : null;
    const update = () => {
      if (
        latestAssistantMessageId &&
        (!replyElement?.isConnected || replyElement.dataset.messageId !== latestAssistantMessageId)
      ) {
        replyElement = findThreadMessageElement(el, latestAssistantMessageId);
      }
      const viewportRect = el.getBoundingClientRect();
      const replyRect = replyElement?.getBoundingClientRect();
      // Rows may be drawn away from their places (row-glide.ts); the pills go by the places.
      const glide = glideRef.current;
      const offset = replyElement ? (glide?.offsetOf(replyElement) ?? 0) : 0;
      const next = deriveThreadNavigationVisibility(
        {
          scrollTop: el.scrollTop,
          scrollHeight: glide?.scrollHeight() ?? el.scrollHeight,
          viewportTop: viewportRect.top,
          viewportHeight: el.clientHeight,
          replyTop: replyRect ? replyRect.top - offset : null,
          replyBottom: replyRect ? replyRect.bottom - offset : null,
          replyHeight: replyRect?.height ?? null,
        },
        SCROLL_LOCK_PX,
      );
      setVisibility((current) =>
        current.nearBottom === next.nearBottom &&
        current.startOfReplyVisible === next.startOfReplyVisible
          ? current
          : next,
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = new ResizeObserver(update);
    if (contentRef.current) ro.observe(contentRef.current);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      ro.disconnect();
    };
  }, [viewportRef, contentRef, glideRef, latestAssistantMessageId]);

  const nextNewMessageCounter = updateThreadNewMessageCounter(newMessageCounter, {
    historyKey,
    newestKey,
    totalMessageCount,
    nearBottom: visibility.nearBottom,
  });
  if (nextNewMessageCounter !== newMessageCounter) {
    // Derive during render so a batched arrival never paints a stale count for
    // one frame. Older-history growth updates the baseline but not the count.
    setNewMessageCounter(nextNewMessageCounter);
  }

  const bottomVisible = !visibility.nearBottom;
  // Reading back through history (newest message unchanged, nothing running) ->
  // "Scroll to end"; a reply appended or streaming below since we left the
  // bottom -> "New messages". The local tail counter resets on return to the
  // bottom and ignores older rows prepended above.
  const hasNew = isRunning || nextNewMessageCounter.count > 0;
  const newMessageLabel =
    hasNew && nextNewMessageCounter.count >= 2
      ? `New messages (${nextNewMessageCounter.count})`
      : hasNew
        ? "New messages"
        : "Scroll to end";

  // Both shown: they stand either side of the centre, 8 px apart; one alone stands at the centre.
  const bothShown = visibility.startOfReplyVisible && bottomVisible;

  return (
    // Always mounted so the controls can animate both in and out; visibility
    // and interactivity toggle by class. Both pills share one grid cell at the
    // centre and only ever move by transform and opacity (private-repo/1p/plans/panels/ B7):
    // their boxes never change size, and the side each takes beside the other
    // is a translate by half its own width. They sit outside the transcript
    // region, so the sidebar's pending chat navigation hides them by their own
    // data attribute (index.css), or they stayed on the blank surface.
    <div
      ref={controlsRef}
      data-thread-navigation-pills
      className="pointer-events-none absolute inset-x-0 bottom-full mb-2 grid justify-items-center px-2 z-20"
    >
      <button
        type="button"
        onClick={onJumpToReplyStart}
        aria-hidden={!visibility.startOfReplyVisible}
        tabIndex={visibility.startOfReplyVisible ? 0 : -1}
        className={cn(
          "col-start-1 row-start-1 inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-lg hover:bg-muted",
          THREAD_PILL_MOTION,
          visibility.startOfReplyVisible ? THREAD_PILL_SHOWN : THREAD_PILL_HIDDEN,
          bothShown && "-translate-x-[calc(50%_+_4px)]",
        )}
      >
        <ArrowUp className="h-3.5 w-3.5" />
        Start of reply
      </button>
      <button
        type="button"
        onClick={onJumpToBottom}
        aria-hidden={!bottomVisible}
        tabIndex={bottomVisible ? 0 : -1}
        className={cn(
          "col-start-1 row-start-1 inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-lg ring-1 ring-black/5 hover:bg-primary/90",
          THREAD_PILL_MOTION,
          bottomVisible ? THREAD_PILL_SHOWN : THREAD_PILL_HIDDEN,
          bothShown && "translate-x-[calc(50%_+_4px)]",
        )}
      >
        <ArrowDown className="h-3.5 w-3.5" />
        {newMessageLabel}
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
  tabsSide = "right",
  topLeft,
  topRight,
  hideScrollbar = false,
  onScrolledChange,
  scrollToBottomSignal,
  readOnly = false,
  readOnlyNotice,
  emptyNotice,
  aboveComposer,
  onWorkspaceOpen,
  onPreviewUrlOpen,
  onImagePreviewOpen,
  onNewChat,
  centerOnEmpty,
  historyLoading,
  historyLoadingStartedAt,
  centerFooter,
  composerBelowLeading,
  composerDraftSwitchKey,
  composerDraftCarryOverRef,
  composerLiveDraftRef,
  composerFootnote,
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
  hideSpeakBack,
  hideVoiceMessage,
  hideVoiceCall,
  hideModelControls,
  hideQuickActions,
  leading,
  openAtTop = false,
  entrySheet = false,
  entryAlign = "center",
}: ThreadProps) => {
  const { overrideHidden: sidebarHidden, hidden: sidebarOff } = useSidebarCollapse();
  const isMobile = useIsMobile();
  const { sidekickPanel } = useSurface();
  // This is the same focus signal Layout uses to slide the mobile tab bar out.
  // Share it with the composer below so this thread adds no duplicate listener.
  const keyboardOpen = useKeyboardOpen();
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);
  // A compaction is the platform working on the conversation, not the agent: the compaction card says so, and the
  // cube swarm that plays while the agent works stays out of it.
  const isCompacting = useChatIsCompacting();
  const [voiceResponseActive, setVoiceResponseActive] = useState(false);

  // Open reveal (see the settle-then-reveal effect below, after the viewport
  // refs are declared). Latched so it fires once on load and never replays on
  // streaming chunks, polls, or in-place reconciles; resets naturally because
  // the Thread remounts per session. Driven off the aui message count so it's
  // agnostic to chat type/surface. See `.chat-thread-reveal` in index.css.
  const messageCount = useAuiState((s) => s.thread.messages.length);
  // The newest message's identity: it changes when a message arrives, also once the window is full and slides.
  const newestMessageId = useAuiState((s) => s.thread.messages[s.thread.messages.length - 1]?.id ?? null);
  // Where the list ends, its newest transcript entry (prepend-anchor.tsx): the same when the last row only took in
  // its own earlier entries and came back under an older id, and while the running reply's placeholder or overlay
  // changes its id.
  const newestEndKey = useAuiState((s) => listEndKeyOf(s.thread.messages));
  const latestAssistantMessageId = useAuiState((s) =>
    findCurrentAssistantReplyId(s.thread.messages),
  );
  // Where the current turn starts, for the reply-start hold (reply-start-hold.ts).
  const latestOperatorMessageId = useAuiState((s) => findLatestOperatorMessageId(s.thread.messages));
  const threadTailTrace = useAuiState((s) =>
    chatDebug.enabled
      ? s.thread.messages
          .slice(-3)
          .map((m) => `${m.role}:${m.id}${m.role === "user" ? `(${JSON.stringify(m.content.map((p) => (p.type === "text" ? p.text.slice(0, 24) : p.type)).join("|"))})` : ""}`)
          .join(" ")
      : "",
  );
  useEffect(() => {
    if (!chatDebug.enabled) return;
    chatDebug.log("state", "progress:reply", undefined,
      `current=${latestAssistantMessageId} tail=[${threadTailTrace}]`);
  }, [latestAssistantMessageId, threadTailTrace]);
  const joinedTodoCallKeys = useAuiState((s) =>
    joinTodoCallRenderKeys(findLatestTodoCallRenderKeys(s.thread.messages)),
  );
  const latestTodoCallKeys = useMemo(() => splitTodoCallRenderKeys(joinedTodoCallKeys), [joinedTodoCallKeys]);
  const waitingCard = useAuiState((s) => findWaitingCard(s.thread.messages));
  // threadRevealed comes from useThreadReveal below (after its inputs exist).

  const agentIsRemote = useChatAgentIsRemote();
  const { sessionKey: runtimeSessionKey, agentName: composerAgentId, queuedCount, inboxEntry } = useChatComposer();
  // Memoise callbacks object so the context value is stable across renders.
  // The individual callbacks may change, but the context ref only updates
  // when they actually do -- avoiding message component remounts.
  const callbacks = useMemo<MessageCallbacks>(
    () => ({
      onWorkspaceOpen,
      onPreviewUrlOpen,
      onImagePreviewOpen,
      ...offeredTranscriptActions(
        { onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage },
        { readOnly: !!readOnly, remoteAgent: agentIsRemote, sessionKey: runtimeSessionKey },
      ),
    }),
    [onWorkspaceOpen, onPreviewUrlOpen, onImagePreviewOpen, onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage, readOnly, agentIsRemote, runtimeSessionKey],
  );

  // Track whether the thread is empty (no messages) for centered layout.
  // Default to false when centerOnEmpty is off (active chat via URL) so the
  // composer doesn't flash to centred on remount/resize.
  // Voice mode drops out of the centred welcome immediately: starting a call
  // should land in the chat view (composer at the bottom, thread ready for
  // the live transcript) exactly like sending a first message.
  const [threadEmpty, setThreadEmpty] = useState(!!centerOnEmpty);
  const handleEmptyChange = useCallback((empty: boolean) => setThreadEmpty(empty), []);
  // Rows count too: a thread that opens with rows never mounts its empty branch, so the tracker alone would keep it
  // centred, with the rows hidden.
  const centered = !!(centerOnEmpty && threadEmpty && messageCount === 0 && !voiceMode);

  // Message window (progressive loading for large threads)
  const {
    hasOlder,
    loadOlder,
    entryNavigation,
    navigationTarget,
  } = useMessageWindow();
  const navigationTargetMissing = entryNavigation.state === "found" && !navigationTarget;
  const navigationOwnsEmptyState = entryNavigation.state !== "idle";

  // useChatSync is the history authority. The count of messages handed to
  // assistant-ui closes a small handoff race where loading had completed but
  // its store still reported an empty thread, which briefly painted "No
  // messages yet" before the fetched messages appeared. Never the count of
  // rows loaded: rows can draw nothing, and the chat then loaded for ever.
  const {
    loading: isLoadingHistory,
    messageCount: loadedHistoryMessageCount,
    drawnMessageCount: handedOverMessageCount,
    historyKey,
    seededFromRevisitCache,
    sessionNotFound = false,
    damagedChat = null,
  } = useChatHistoryState();
  const historyPending =
    !!historyLoading ||
    isLoadingHistory ||
    (messageCount === 0 && handedOverMessageCount > 0);
  // A deep-link owns initial scroll only while its one fetch or exact-card
  // scroll is pending. Typed misses are terminal and release this immediately.
  const [completedNavigationKey, setCompletedNavigationKey] = useState("");
  const activeNavigationKey = entryNavigation.state === "idle" ? null : entryNavigation.key;
  const previousActiveNavigationKeyRef = useRef(activeNavigationKey);
  useLayoutEffect(() => {
    const previousActiveNavigationKey = previousActiveNavigationKeyRef.current;
    previousActiveNavigationKeyRef.current = activeNavigationKey;
    setCompletedNavigationKey((current) =>
      reconcileCompletedThreadNavigationKey(
        current,
        previousActiveNavigationKey,
        activeNavigationKey,
      ),
    );
  }, [activeNavigationKey]);
  const navigationScrollPending = Boolean(
    navigationTarget &&
    (entryNavigation.state === "found" || entryNavigation.state === "summarised") &&
    completedNavigationKey !== entryNavigation.key,
  );
  const suppressAutoScroll = openAtTop || entryNavigation.state === "loading" || navigationScrollPending;

  const viewportRef = useRef<HTMLDivElement>(null);
  // Whether the viewport is wide enough for the avatars outside the reading
  // column; measured, because the sidebar and the preview panes decide the
  // thread's width, not the window's.
  const [outboardAvatarRoom, setOutboardAvatarRoom] = useState(!entrySheet);
  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // The observer's update renders at once (flushSync), inside the frame the
    // width changed in, before it paints. Left to React's own schedule, a
    // long thread's render landed a frame or more later (about 120 ms beside
    // tabs): hiding or showing the tabs painted the new width with the old
    // avatar rows, then every operator row lost or gained its avatar row
    // (about 20 px), a second reflow the reader saw. The value rarely
    // changes, and an unchanged one costs nothing.
    // An Inbox entry's rows keep their avatars inside the card's column, whatever the width (the panel's 1296).
    const observer = new ResizeObserver(() => {
      const room = !entrySheet && hasOutboardAvatarRoom(el.clientWidth);
      flushSync(() => setOutboardAvatarRoom(room));
    });
    observer.observe(el);
    setOutboardAvatarRoom(!entrySheet && hasOutboardAvatarRoom(el.clientWidth));
    return () => observer.disconnect();
  }, [entrySheet]);
  // What a tap on Voice call found missing (VoiceOrb's onSetupNeeded): a card above the composer, gone on dismiss,
  // on its button, on the next call and on another chat.
  const [voiceSetupNeed, setVoiceSetupNeed] = useState<VoiceSetupNeed | null>(null);
  useEffect(() => {
    if (voiceMode) setVoiceSetupNeed(null);
  }, [voiceMode]);
  useEffect(() => {
    setVoiceSetupNeed(null);
  }, [runtimeSessionKey]);
  const contentRef = useRef<HTMLDivElement>(null);
  // Less than a pixel of room above the first row, taking up the fraction of a move when older rows come in, so the
  // scroll that holds the reader's place is whole (prepend-anchor.tsx).
  const topRoomRef = useRef<HTMLDivElement>(null);
  // A chat with older history keeps its rows at the bottom of the view, its newest message just above the composer,
  // even while what is loaded does not fill the view (an opening page of mostly hidden or folded rows). Older rows
  // then come in above with nothing on screen moving, and the prepend hold never needs room under the last message.
  // Top-aligned, that room was the empty view under the rows and stayed there, so the chat opened with its end high
  // and a gap above the composer. Set at render time and kept for the mount: once the last older page lands the rows
  // stay where they are.
  const [endAligned, setEndAligned] = useState(hasOlder);
  if (hasOlder && !endAligned) setEndAligned(true);

  // The one detected case that waits: the opening page does not fill the view
  // and older history exists, so the chat stays hidden while the sentinel
  // fetches that page (useThreadReveal caps it). Set by the arming effect below.
  const [prefillHold, setPrefillHold] = useState(false);
  const prefillHeldAtCountRef = useRef(0);
  const threadRevealed = useThreadReveal({
    messageCount,
    suppressAutoScroll,
    seededFromRevisitCache,
    viewportRef,
    holdReveal: prefillHold,
  });

  // Arm only after the initial bottom pin settles. Once armed, approaching the
  // top widens the local window and then pages older history from the server.
  // A transcript that does not fill the view is the exception: its top is on
  // screen, so the history the opening page left out is armed at once, while
  // the thread settles, and asked for with no dwell (the operator, 2026-10-13:
  // a short chat's first message must not pop in a second after the rest, and
  // the chat must not wait for it either). Nothing is pinned above a thread
  // that does not scroll, so paging early cannot move what the reader sees.
  const [sentinelArmed, setSentinelArmed] = useState(false);
  const [sentinelEager, setSentinelEager] = useState(false);
  useEffect(() => {
    if (sentinelArmed || messageCount === 0) return;
    const el = viewportRef.current;
    if (el && el.scrollHeight <= el.clientHeight + 1) {
      setSentinelEager(true);
      setSentinelArmed(true);
      if (hasOlder && !threadRevealed) {
        prefillHeldAtCountRef.current = messageCount;
        setPrefillHold(true);
      }
      return;
    }
    if (!threadRevealed) return;
    const t = setTimeout(() => setSentinelArmed(true), 500);
    return () => clearTimeout(t);
  }, [threadRevealed, sentinelArmed, messageCount, hasOlder]);
  // The page landed (more messages), or there was nothing older after all:
  // let the reveal's settle run. The reveal's own cap covers a failed fetch.
  useEffect(() => {
    if (!prefillHold) return;
    if (messageCount !== prefillHeldAtCountRef.current || !hasOlder || threadRevealed) setPrefillHold(false);
  }, [prefillHold, messageCount, hasOlder, threadRevealed]);

  // Keep an opened transcript blank while history hands off into the hidden
  // settling thread. The composer remains available below it. The boolean
  // stays true across the handoff, so the shared loader has one continuous
  // delay rather than restarting when messages arrive.
  // Keyed on the runtime's own session, not on voiceSessionKey. That prop
  // exists to point the voice orb at the right session and only the main chat
  // passes it, so the site-assist panel -- which has a session like any other
  // opened chat -- silently got no loader: an empty frame, then the chat.
  const openedChatPending =
    Boolean(runtimeSessionKey) &&
    entryNavigation.state === "idle" &&
    !centered &&
    !threadRevealed &&
    (historyPending || messageCount > 0);
  const emptyStatePending = historyPending || threadIsRunning;

  // Report scrolled-away-from-top to the host (see `onScrolledChange`). A scroll
  // listener alone is enough: when content shrinks below the fold the browser
  // clamps scrollTop and fires scroll, so the flag clears on its own. The
  // initial sync matters because history restore scrolls to the bottom before
  // this effect ever runs.
  useEffect(() => {
    const el = viewportRef.current;
    if (!onScrolledChange || !el) return;
    let last: boolean | null = null;
    const sync = () => {
      const next = el.scrollTop > 0;
      if (next === last) return;
      last = next;
      onScrolledChange(next);
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    return () => el.removeEventListener("scroll", sync);
  }, [onScrolledChange]);

  // The agent avatar strip (`aboveComposer`) sits in-flow above the composer, so
  // its height change (0 <-> N when agents appear/disappear) shrinks/grows the
  // viewport's clientHeight. The viewport's own observers watch its content, not
  // this sibling, so we re-pin to the bottom ourselves when the operator is
  // already pinned -- otherwise the newest message slides out of view as the
  // slider opens. `stickToBottomRef` is read off scroll position and is NOT
  // updated by a resize (no scroll event fires), so it still reflects the
  // pre-change state when the slider's ResizeObserver fires.
  const hasCooldownWait = useChatCooldownWait() !== null;
  // Kept once a wait has shown, so its line can close.
  const [hadCooldownWait, setHadCooldownWait] = useState(hasCooldownWait);
  if (hasCooldownWait && !hadCooldownWait) setHadCooldownWait(true);
  const { waiting: waitingPermissionRequests, pinned: pinnedPermissions, markResolved: markPermissionRequestResolved } =
    usePendingPermissionRequests(!readOnly ? runtimeSessionKey : undefined);
  const hasAboveComposerSlot = !readOnly
    ? aboveComposer != null || hasCooldownWait || hadCooldownWait || waitingPermissionRequests.length > 0
    : inboxEntry === true && (hasCooldownWait || hadCooldownWait);
  const aboveComposerRef = useRef<HTMLDivElement>(null);
  // The scroll lock: true while there are <= SCROLL_LOCK_PX of content hidden
  // below the visible viewport (i.e. the operator is within that many px of the
  // bottom). Read off scroll position only (a resize fires no scroll event), so
  // on a resize it still reflects the pre-change state -- a growing composer or
  // slider never spuriously releases the lock.
  const stickToBottomRef = useRef(!openAtTop);
  // Opening at the top holds there: nothing sticks to the end (not the mount's first look, taken while the rows are
  // still short, nor the growth as cards and pictures draw) until the reader scrolls or sends. Once at the end by
  // their own hand, new rows are followed as anywhere else.
  const topHoldRef = useRef(openAtTop);
  // A deliberate scroll-UP releases the lock at once, even inside the band:
  // otherwise the next streamed chunk re-pins and drags the operator back down
  // while they're trying to read up. The 300px band keeps a fast reply followed,
  // but it must not override the operator's own intent. A programmatic pin only
  // ever moves scrollTop DOWN (toward the bottom) and grows scrollHeight, so an
  // upward move with no shrink is unambiguously the operator. The release latches
  // until they're back at the very bottom (sending or tapping the pill both land
  // there and re-arm it).
  const lockReleasedRef = useRef(false);
  // Opening a chat lands at its newest message (private-repo/1p/plans/ui-shell/ B52). Until
  // the person acts on the transcript or a run starts once it is on screen,
  // the chat is landing: the lock above holds whatever the distance, and the
  // reply-start hold stands aside, so a card in the transcript that draws
  // after the reveal is followed to the bottom instead of holding the view
  // where its reply starts (thread-landing.ts). Thread remounts per session,
  // so every open lands afresh.
  // A thread opening at its top has no landing: it follows new rows only once the reader is at the end.
  const [landing] = useState(() => {
    const opening = createThreadLanding(threadIsRunning);
    if (openAtTop) opening.end();
    return opening;
  });
  useLayoutEffect(() => {
    landing.observeRun(threadIsRunning, threadRevealed);
  }, [landing, threadIsRunning, threadRevealed]);
  // The scrollTop the follow below or a hold (lib/keep-in-place.ts) just set
  // to hold the anchor. Its own scroll event arrives a frame later, often after
  // a second wave of reflow (the identity rows swapping when the column's width
  // changes); capturing the anchor there would take the shifted position as the
  // reader's, and re-arming follow there would yank a held reply to the bottom.
  // Opening and closing the tabs beside the chat lost the reader's place this
  // way.
  const ownScrollTopRef = useRef<number | null>(null);
  // Marks a scrollTop the thread set to hold an anchor as its own. A move that changed nothing fires no event, so
  // the mark lasts one frame at most.
  const markOwnScrollTop = useCallback((top: number) => {
    ownScrollTopRef.current = top;
    requestAnimationFrame(() => {
      if (ownScrollTopRef.current === top) ownScrollTopRef.current = null;
    });
  }, []);
  // A tab switch in a card holds its track on screen (lib/keep-in-place.ts). The thread offers that hold for its
  // viewport: a one-frame skip of the follow below, and room under the last message when the card is last and the
  // switch shrank the range (reply-start-hold.ts). The room goes as it leaves the view and with the next message.
  const followSkip = useMemo(createFollowSkip, []);
  const spacerElRef = useRef<HTMLDivElement>(null);
  const bottomSpacerRef = useRef<ReturnType<typeof createBottomSpacer> | null>(null);
  useEffect(() => {
    const el = viewportRef.current;
    const spacer = spacerElRef.current;
    if (!el || !spacer) return;
    const bottom = createBottomSpacer(spacer);
    bottomSpacerRef.current = bottom;
    const off = registerScrollerHold(el, {
      skipFollow: followSkip.set,
      extendBottom: bottom.extend,
      markOwnScroll: markOwnScrollTop,
    });
    return () => {
      off();
      bottom.collapse();
      bottomSpacerRef.current = null;
    };
  }, [followSkip, markOwnScrollTop]);
  // The next message removes the room. A last row that came back under an older id, as older entries of its reply
  // came in above, is not a next message: the room may be the one the prepend hold just made (makePrependRoom), and
  // this effect runs after that hold in the same commit. Nor is the running reply's placeholder taking a fresh id.
  // Nor is the running reply being written down.
  const newestRole = useAuiState((s) => s.thread.messages[s.thread.messages.length - 1]?.role ?? null);
  const newestSeenRef = useRef({ id: newestMessageId, end: newestEndKey, count: messageCount });
  useLayoutEffect(() => {
    const seen = newestSeenRef.current;
    const now = { id: newestMessageId, end: newestEndKey, count: messageCount };
    newestSeenRef.current = now;
    if (isReplyWrittenDown(seen, { ...now, role: newestRole })) return;
    if (seen.id !== newestMessageId && seen.end !== newestEndKey) bottomSpacerRef.current?.collapse();
  }, [newestMessageId, newestEndKey, messageCount, newestRole]);
  // A thread that did not fill the view has no range to hold its rows by as older ones come in above them: the hold
  // asks for room under the last message first, and the room goes as the bottom spacer's always does.
  const makePrependRoom = useCallback((px: number) => bottomSpacerRef.current?.extend(px), []);
  // When following is off, keep one visible message at the same viewport
  // offset. This distinguishes a prepend or resize ABOVE the reader from an
  // append below: total scrollHeight cannot make that distinction.
  const readerAnchorRef = useRef<ThreadReaderAnchor | null>(null);
  // The scrollTop the reader's anchor reads true at: where it was taken, or where the follow put the view back to it.
  const readerAnchorTopRef = useRef(0);
  // The content's height as its resize callback last handled it. A scroll event comes before that callback in the
  // frame, so one that sees another height sees rows that have changed shape and not yet been put back.
  const contentSeenHeightRef = useRef<number | null>(null);
  const anchorReader = useCallback((el: HTMLElement) => {
    readerAnchorRef.current = captureThreadReaderAnchor(el);
    readerAnchorTopRef.current = el.scrollTop;
  }, []);
  // The reader's anchor at their scroll: taken afresh when the rows are as the content's resize callback left them,
  // else carried along the scroll, so that callback puts back what the rows moved and keeps the reader's own step
  // (shiftThreadReaderAnchor).
  const followReader = useCallback((el: HTMLElement) => {
    const anchor = readerAnchorRef.current;
    const seen = contentSeenHeightRef.current;
    const content = contentRef.current;
    if (anchor && seen !== null && content && Math.abs(content.getBoundingClientRect().height - seen) > 0.5) {
      readerAnchorRef.current = shiftThreadReaderAnchor(anchor, el.scrollTop - readerAnchorTopRef.current);
      readerAnchorTopRef.current = el.scrollTop;
      return;
    }
    anchorReader(el);
  }, [anchorReader]);
  const threadRevealedRef = useRef(threadRevealed);
  threadRevealedRef.current = threadRevealed;
  // A card that draws from its placeholder just after the chat shows is part of opening it, and is placed at once.
  const landsUntilRef = useRef(0);
  // The rows ease to where the follow has put them (row-glide.ts), and the follow waits while something in the thread
  // is being pressed (pointer-hold.ts).
  const glideRef = useRef<RowGlide | null>(null);
  const pointerHoldRef = useRef<PointerHold | null>(null);
  // What leaves the thread fades out here, over its old place (lib/leaving-ghost.ts).
  const ghostLayerRef = useRef<HTMLDivElement>(null);
  // The follow: the one place that puts the thread at its end. `press`: the person asked to go there.
  const followEnd = useCallback((press = false) => {
    const el = viewportRef.current;
    if (!el) return;
    const glide = glideRef.current;
    const opening = !threadRevealedRef.current || (landing.active && performance.now() < landsUntilRef.current);
    const waits = !press && !opening && pointerHoldRef.current?.held === true;
    glide?.lift();
    if (!waits) el.scrollTop = el.scrollHeight;
    if (opening) glide?.land();
    else glide?.moved(!waits);
  }, [landing]);
  useEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const glide = createRowGlide(el, content, composerAreaRef.current?.parentElement ?? el);
    const hold = createPointerHold(content, () => {
      if (stickToBottomRef.current) followEnd();
    });
    glideRef.current = glide;
    pointerHoldRef.current = hold;
    const layer = ghostLayerRef.current;
    const offLayer = layer ? registerGhostLayer(el, { element: layer, easing: () => glide.easing, left: moveLeft }) : undefined;
    if (threadRevealedRef.current && stickToBottomRef.current) glide.land();
    return () => {
      offLayer?.();
      glide.dispose();
      hold.dispose();
      glideRef.current = null;
      pointerHoldRef.current = null;
    };
  }, [followEnd]);
  // Shown at its end: the next move is counted from here.
  useLayoutEffect(() => {
    if (!threadRevealed) return;
    landsUntilRef.current = performance.now() + OPENING_MS;
    if (stickToBottomRef.current) glideRef.current?.land();
  }, [threadRevealed]);
  // Older rows came in above, and the hold put the first message on screen back on the very position it had, in the
  // commit (prepend-anchor.tsx). Its scroll is the thread's own. The move was whole, so the range grew by as much as
  // the scroll: a chat at its end is still at its end, and a reader's anchor is where it was. What the commit brought
  // can still change shape before the frame paints, so the content resize callback of that frame puts back what moved
  // since (prependHoldRef), and only that: a scroll made in between stands.
  //
  // Whether the thread followed its end is read here, at the commit, and kept with the hold. Rows of the page that
  // shrink after the commit (long a2a and teammate messages folding, 1,859 px on a2a-42a207ea) can shorten the range
  // under the held scrollTop, and the browser clamps it to the end. That clamp is not the reader coming back to the
  // end: read in the resize callback, the follow it re-armed threw a reader 440 px up the thread to the bottom (the
  // review of 2026-10-13).
  //
  // If no resize settles the hold (a top insertion that changed no height, as older records merge into the first
  // row), it settles itself two frames later. For a reader away from the end, onScroll ignores the scroll events made
  // while the hold is pending, the reader's own among them, so the reader's anchor is taken afresh there; dropped
  // unsettled, the anchor from before their scroll came back with the next resize and undid it (-200 px where -160
  // was right, the review of 2026-10-13).
  const prependHoldRef = useRef<{ again: () => number | null; following: boolean } | null>(null);
  const onPrependHeld = useCallback((top: number | null, again: () => number | null) => {
    if (top !== null) markOwnScrollTop(top);
    const hold = { again, following: stickToBottomRef.current };
    prependHoldRef.current = hold;
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (prependHoldRef.current !== hold) return;
        prependHoldRef.current = null;
        const el = viewportRef.current;
        if (hold.following || !el) return;
        const held = settlePrependHold(el, hold.again, false, () => anchorReader(el));
        if (held !== null) markOwnScrollTop(held);
      }),
    );
  }, [markOwnScrollTop, anchorReader]);
  const navigationScrollIntentRef = useRef<(deltaY: number) => void>(() => undefined);
  const registerNavigationScrollIntent = useCallback((deltaY: number) => {
    navigationScrollIntentRef.current(deltaY);
  }, []);
  const forwardNavigationScroll = useCallback((deltaY: number) => {
    const el = viewportRef.current;
    if (!el) return false;
    return forwardThreadNavigationScroll(el, deltaY, registerNavigationScrollIntent);
  }, [registerNavigationScrollIntent]);
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    let lastTop = el.scrollTop;
    let lastHeight = el.scrollHeight;
    const rangeNow = () => glideRef.current?.scrollHeight() ?? el.scrollHeight;
    const dist = () => rangeNow() - el.scrollTop - el.clientHeight;
    const recompute = () => {
      stickToBottomRef.current = !lockReleasedRef.current && !topHoldRef.current && (landing.active || dist() <= SCROLL_LOCK_PX);
      if (stickToBottomRef.current) readerAnchorRef.current = null;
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
    // Scroll input is the person acting on the transcript: the landing is over.
    const markInput = () => { lastInputAt = Date.now(); landing.end(); topHoldRef.current = false; };
    const userIntent = () => scrollbarDrag || Date.now() - lastInputAt < 1500;
    const releaseFollow = () => {
      glideRef.current?.rest();
      lockReleasedRef.current = true;
      recompute();
      followReader(el);
    };
    const registerScrollIntent = (deltaY = 0) => {
      markInput();
      if (deltaY < 0) releaseFollow();
    };
    navigationScrollIntentRef.current = registerScrollIntent;
    const onPointerDown = (e: PointerEvent) => {
      // Any press in the transcript ends the landing: what the person presses
      // (a card's tab, a link) is theirs to keep in view.
      landing.end();
      // Only a press on the scrollbar itself is scroll intent (target is the
      // viewport, offsetX past clientWidth = the scrollbar strip). Content
      // clicks must not open a release window.
      if (e.target === el && e.offsetX >= el.clientWidth) {
        scrollbarDrag = true;
        markInput();
        releaseFollow();
      }
    };
    const onPointerUp = () => {
      if (scrollbarDrag) { scrollbarDrag = false; markInput(); }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      landing.end();
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(e.key)) markInput();
    };
    const readScroll = () => {
      // Room left under the last message by a tab switch goes as it leaves the view (reply-start-hold.ts).
      bottomSpacerRef.current?.trim(el);
      const top = el.scrollTop;
      const height = rangeNow();
      // Older rows came in for a reader away from the end, and the hold is still to settle (onPrependHeld): this
      // scroll is the hold's own, or the browser clamping it as rows above shrank. Neither re-arms the follow, and
      // the frame's resize callback puts the view back and takes the reader's anchor afresh (settlePrependHold), or
      // the hold settles itself two frames on when no resize comes.
      const prependHold = prependHoldRef.current;
      if (prependHold && !prependHold.following) {
        lastTop = top;
        lastHeight = height;
        ownScrollTopRef.current = null;
        return;
      }
      // Content shrinking (a tool/reasoning card collapsing) clamps scrollTop down
      // and fires a scroll event -- not an operator scroll-up, so ignore it.
      const shrank = height < lastHeight;
      // Nor is the clamp the reader coming back to the end. Rows that fold above a reader away from the end, once the
      // hold above has settled, can shorten the range by more than lay below the view, and the browser clamps
      // scrollTop to the new end: the last scrollTop is past it. Taken as a return to the end, the clamp re-armed the
      // follow and the resize callback pinned the reader to the bottom, 440 px on a2a-42a207ea at 1440 with a fold
      // 60 ms and 400 ms after the page landed (the review of 2026-10-13). The follow stays off and the reader's anchor
      // stays where it was taken, so the resize callback puts the rows back where the reader had them. A step the
      // reader scrolled in the same frame is lost in the clamp; nothing tells it apart.
      if (shrank && !stickToBottomRef.current && lastTop > height - el.clientHeight + 1 && dist() <= 1) {
        lastTop = top;
        lastHeight = height;
        ownScrollTopRef.current = null;
        return;
      }
      const own = ownScrollTopRef.current;
      ownScrollTopRef.current = null;
      const isOwnScroll = own !== null && Math.abs(top - own) <= 1;
      if (top < lastTop - 1 && !shrank && dist() > 2 && userIntent()) lockReleasedRef.current = true;
      else if (dist() <= 2 && !isOwnScroll) lockReleasedRef.current = false; // back at bottom -> re-arm
      lastTop = top;
      lastHeight = height;
      recompute();
      // The follow has just let go: the reader's anchor is taken with every row in its place.
      if (!stickToBottomRef.current) glideRef.current?.rest();
      if (!stickToBottomRef.current && !isOwnScroll) followReader(el);
    };
    const onScroll = () => {
      // A reader away from the end has no row drawn away from its place.
      if (!stickToBottomRef.current) glideRef.current?.rest();
      readScroll();
      if (stickToBottomRef.current) glideRef.current?.scrolled();
      else glideRef.current?.rest();
    };
    // Wheel up is the operator's intent even before the scroll lands, so release a
    // frame earlier and stop the band re-pinning them mid-gesture.
    const onWheel = (e: WheelEvent) => {
      registerScrollIntent(e.deltaY);
    };
    const onTouchMove = () => {
      registerScrollIntent();
    };
    recompute();
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("keydown", onKeyDown);
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("keydown", onKeyDown);
      if (navigationScrollIntentRef.current === registerScrollIntent) {
        navigationScrollIntentRef.current = () => undefined;
      }
    };
  }, [landing, followReader]);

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
    // A send follows the end from here: set now, not on the scroll event the jump fires a frame later, so rows that
    // grow in between are followed too (an open-at-top thread is not stuck until this point).
    topHoldRef.current = false;
    stickToBottomRef.current = true;
    lockReleasedRef.current = false;
    readerAnchorRef.current = null;
    let stableFrames = 0;
    let lastH = -1;
    const start = Date.now();
    const tick = () => {
      const el = viewportRef.current;
      if (!el) return;
      if (lockReleasedRef.current) return; // operator scrolled up mid-hold
      followEnd(true);
      const h = glideRef.current?.scrollHeight() ?? el.scrollHeight;
      if (h === lastH) stableFrames += 1;
      else { stableFrames = 0; lastH = h; }
      // 3 stable frames = settled (the band follow takes over from here). The
      // 700ms cap outlasts the slider's 300ms transition but won't force-pin a
      // long-streaming reply indefinitely.
      if (stableFrames >= 3 || Date.now() - start > 700) return;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, [followEnd]);

  // A host-driven send lands like the operator's own: same latch re-arm, same
  // settle-and-hold, so the answer is not composed off-screen.
  const firstScrollSignalRef = useRef(scrollToBottomSignal);
  useEffect(() => {
    if (scrollToBottomSignal === undefined) return;
    if (firstScrollSignalRef.current === scrollToBottomSignal) return;
    firstScrollSignalRef.current = scrollToBottomSignal;
    scrollToBottom();
  }, [scrollToBottomSignal, scrollToBottom]);

  // Leave the follow latch released after an explicit jump up. An instant jump
  // avoids a smooth-scroll frame near the bottom re-arming the latch and pulling
  // the operator straight back down if the reply is still streaming.
  const scrollToLatestReplyStart = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !latestAssistantMessageId) return;
    const reply = findThreadMessageElement(el, latestAssistantMessageId);
    if (!reply) return;
    glideRef.current?.rest();
    const viewportRect = el.getBoundingClientRect();
    const replyRect = reply.getBoundingClientRect();
    lockReleasedRef.current = true;
    stickToBottomRef.current = false;
    el.scrollTop = getThreadMessageScrollTop({
      currentScrollTop: el.scrollTop,
      viewportTop: viewportRect.top,
      messageTop: replyRect.top,
    });
  }, [latestAssistantMessageId]);

  const scrollToElement = useCallback(
    (target: HTMLElement, { topGapPx }: { topGapPx?: number } = {}) => {
      const el = viewportRef.current;
      if (!el || !el.contains(target)) return;
      landing.end();
      topHoldRef.current = false;
      glideRef.current?.rest();
      const viewportRect = el.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      lockReleasedRef.current = true;
      stickToBottomRef.current = false;
      el.scrollTop = getThreadMessageScrollTop({
        currentScrollTop: el.scrollTop,
        viewportTop: viewportRect.top,
        messageTop: targetRect.top,
        topGapPx,
      });
      markOwnScrollTop(el.scrollTop);
      anchorReader(el);
    },
    [landing, markOwnScrollTop, anchorReader],
  );

  const threadScrollController = useMemo<ThreadScrollController>(
    () => ({
      scrollToElement,
      isFollowing: () => stickToBottomRef.current,
      getViewport: () => viewportRef.current,
      offsetOf: (el: Element) => glideRef.current?.offsetOf(el) ?? 0,
    }),
    [scrollToElement],
  );

  // The streaming follow. assistant-ui's autoScroll only re-pins within 1px of
  // the bottom, so a fast reply outruns it and strands you short. While the lock
  // is engaged (stickToBottomRef -- within SCROLL_LOCK_PX of the bottom), re-pin
  // to the bottom on every content growth: streamed tokens, late
  // images, an appended message. Scrolling up past the band releases the lock;
  // the send jump and the "scroll to end" pill drop you back into it. Growth at
  // the TOP (loading older history) only happens once you've scrolled up out of
  // the band, so the lock is already off and this leaves it alone.
  //
  // One exception: a card anywhere in the current turn that grows so tall that
  // following would carry its row's start off the top of the view
  // (reply-start-hold.ts) holds the view instead, whatever rows follow it, and
  // the follow lets go as if the operator had scrolled up. Not while the chat
  // lands (thread-landing.ts): a card already in the transcript draws from its
  // placeholder when its record comes in, often after the reveal, and opening
  // the chat must still end at its newest message (B52).
  const turnStartIdRef = useRef(latestOperatorMessageId);
  turnStartIdRef.current = latestOperatorMessageId;
  useEffect(() => {
    const el = viewportRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const growth = createBlockGrowthTracker();
    let turnStart: HTMLElement | null = null;
    const ro = new ResizeObserver(() => {
      const glide = glideRef.current;
      glide?.lift();
      const seenHeight = contentSeenHeightRef.current;
      const height = content.getBoundingClientRect().height;
      contentSeenHeightRef.current = height;
      const turnStartId = turnStartIdRef.current;
      if (!turnStartId) turnStart = null;
      else if (!turnStart?.isConnected || turnStart.dataset.messageId !== turnStartId) turnStart = findThreadMessageElement(el, turnStartId);
      // Every resize, followed or not, so a block's last height is always the one on screen.
      const grown = growth.grown(content, turnStart);
      // A tab switch in a card has just put its track back where it was (lib/keep-in-place.ts): this frame's
      // resize is that switch, and following it would undo the hold. So would a prepend hold still to settle, held
      // again a frame later against the rows' shape before the switch: it is done, and the anchor taken afresh.
      if (followSkip.take()) {
        const settling = prependHoldRef.current !== null;
        prependHoldRef.current = null;
        // A box that closes by its own height holds its place for many frames (ReplyRoom.tsx). What else grew in one of
        // them is followed as in any other frame.
        const grewBeside = hasSelfMoves(content) && seenHeight !== null && height - seenHeight - ownGrowth(content) > 1;
        // Such a box that scrolled nothing has moved nobody: a reader further up is held as in any other frame. The room
        // of a reply closes as the reply ends, and a list above the reader can leave in that very frame. A tab switch
        // writes no such note, and stays whole: what stands beside its card may move with it.
        const readerStays =
          !settling && hasSelfMoves(content) && readerAnchorRef.current !== null && Math.abs(el.scrollTop - readerAnchorTopRef.current) <= 0.5;
        if (stickToBottomRef.current ? !grewBeside : !readerStays) {
          if (!stickToBottomRef.current) anchorReader(el);
          else glide?.held();
          return;
        }
      }
      // Older rows came in this frame (onPrependHeld): put back how far the anchor moved since the commit, as rows
      // changed shape before the paint. The pin to the bottom would put it back only to the half pixel. Content
      // that grew below it as well is still followed, when the thread followed its end as the rows came in and a
      // scroll up has not let go of it since; a reader's anchor is taken afresh, after the hold (settlePrependHold).
      const prependHold = prependHoldRef.current;
      if (prependHold) {
        prependHoldRef.current = null;
        const following = prependHold.following && stickToBottomRef.current;
        const top = settlePrependHold(el, prependHold.again, following, () => anchorReader(el));
        if (top !== null) markOwnScrollTop(top);
        if (following) glide?.land();
        return;
      }
      // As content grows, trim only the off-screen tail of any bottom spacer so real rows replace temporary room.
      if (seenHeight !== null && height > seenHeight + 1) bottomSpacerRef.current?.trim(el);
      if (stickToBottomRef.current) {
        if (grown && threadRevealedRef.current && !landing.active && holdsReplyStart(el, grown)) {
          lockReleasedRef.current = true;
          stickToBottomRef.current = false;
          glide?.rest();
          anchorReader(el);
          return;
        }
        followEnd();
        return;
      }
      const anchor = readerAnchorRef.current;
      if (!anchor) {
        anchorReader(el);
        return;
      }
      const adjustment = getThreadReaderAnchorAdjustment(el, anchor);
      if (adjustment == null) {
        anchorReader(el);
        return;
      }
      readerAnchorRef.current = renewThreadReaderAnchor(el, anchor);
      if (Math.abs(adjustment) > 0.5) {
        el.scrollTop += adjustment;
        // The anchor stays the reader's until they scroll: this scroll's own event must not replace it (see
        // ownScrollTopRef). It reads true at the scrollTop it was put back to.
        markOwnScrollTop(el.scrollTop);
        readerAnchorTopRef.current = el.scrollTop;
      }
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [followSkip, followEnd, landing, markOwnScrollTop, anchorReader]);
  // Read just before the hold measures the rows, which must be in their places then (row-glide.ts).
  const prependHoldActive = useCallback(() => {
    glideRef.current?.lift();
    return threadRevealedRef.current;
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
        if (!stickToBottomRef.current) return;
        followEnd();
        if (Date.now() - start < 360) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    ro.observe(slot);
    return () => ro.disconnect();
  }, [hasAboveComposerSlot, followEnd]);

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
      if (stickToBottomRef.current) followEnd();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [followEnd]);

  // Settle-then-reveal: once content first appears, keep the thread hidden
  // (opacity-0) and pinned to the bottom until its height stops changing, then
  // fade it in. This hides the load-time scroll/height churn -- late content
  // growth (images, markdown, the compaction summary) re-pinning the bottom,
  // and the dev-only StrictMode double seed/fetch -- so the operator never sees
  // the "shows an earlier part, then jumps to the end" flash or the scrollbar
  // jumping. A scroll target (search deep-link) reveals immediately without
  // force-pinning, so it doesn't fight the scroll-to-message. Logic and
  // rationale live in useThreadReveal (unit-tested).

  useLayoutEffect(() => {
    if (
      !navigationTarget ||
      completedNavigationKey === entryNavigation.key ||
      (entryNavigation.state !== "found" && entryNavigation.state !== "summarised")
    ) {
      return;
    }
    const navigationKey = entryNavigation.key;
    let cancelCentering: (() => void) | undefined;
    const completeNavigation = () => {
      setCompletedNavigationKey((current) =>
        current === navigationKey ? current : navigationKey,
      );
    };
    const cancelLookup = scheduleThreadNavigationTargetLookup({
      getViewport: () => viewportRef.current,
      target: navigationTarget,
      onResolved: (target) => {
        // Success and failure are both terminal, so the auto-scroll latch
        // cannot remain suppressed when the card is genuinely absent.
        if (!target) {
          completeNavigation();
          return;
        }
        lockReleasedRef.current = true;
        stickToBottomRef.current = false;
        readerAnchorRef.current = null;
        target.classList.add("search-highlight-msg");
        cancelCentering = scheduleThreadMessageCentering({
          getViewport: () => viewportRef.current,
          getContent: () => contentRef.current,
          message: target,
          onSettled: completeNavigation,
        });
        window.setTimeout(
          () => target.classList.remove("search-highlight-msg"),
          3_000,
        );
      },
    });
    return () => {
      cancelLookup();
      cancelCentering?.();
    };
  }, [
    entryNavigation.state,
    entryNavigation.key,
    completedNavigationKey,
    navigationTarget,
  ]);

  const [loadingOlder, setLoadingOlder] = useState(false);

  // Destination for the composer's mobile quick-action row (Photo / Voice
  // message / Call). The row belongs to the composer -- it drives the
  // composer's file inputs and recorder -- but on a phone it belongs on screen
  // under the greeting, not pinned above the composer at the bottom edge. A
  // callback ref rather than a plain ref: the composer only portals once it
  // has a node, so the state change is what tells it the slot has arrived.
  const [homeQuickActionsSlot, setHomeQuickActionsSlot] = useState<HTMLDivElement | null>(null);
  // The layer the new-chat page's notices portal into, over the space above
  // the centred greeting (home-notices-slot.tsx).
  const [homeNoticesSlot, setHomeNoticesSlot] = useState<HTMLDivElement | null>(null);
  const transcriptRegionRef = useRef<HTMLDivElement | null>(null);

  const anchoredLoadOlder = useCallback(async (): Promise<boolean> => {
    const viewport = viewportRef.current;
    if (viewport && !stickToBottomRef.current) {
      // Capture at the actual paging boundary rather than relying on the last
      // scroll event. The sentinel may fire after layout has already changed.
      // The commit that brings the rows in is held by PrependAnchorKeeper;
      // this anchor serves the frames after it, as the older rows' pictures
      // and cards draw.
      anchorReader(viewport);
    }
    setLoadingOlder(true);
    try {
      return await loadOlder();
    } finally {
      setLoadingOlder(false);
    }
  }, [loadOlder, anchorReader]);

  // The colour ribbons run while the agent is working, and while the voice bot
  // is speaking, but not beside tabs. One flag, two placements (desktop band / phone band).
  const ribbonsActive = workingAnimationActive({
    besideTabs: !!squeezed,
    running: Boolean(threadIsRunning) && !isCompacting,
    voiceSpeaking: Boolean(voiceMode && voiceResponseActive),
  });

  // The corner controls on a phone (DECISIONS 97). The thread spans the
  // screen's width there, so controls floating over its top corners would sit
  // on whatever reaches the top of the view: a card's heading, a reply after a
  // "Start of reply" jump. In the app shell the chat's own controls (topLeft)
  // stand in the floating lane instead, between the sidebar icon and the
  // status corner on the same 10px row (private-repo/1p/plans/ui-shell/ B48,
  // shell/phone-lane): the page already starts under the lane, so the thread
  // starts right under it with no row of its own for them, and nothing in it
  // ever passes beneath them. Where there is no lane (outside Layout: the
  // Bootstrap gate with its providers button at topRight) the corners keep a
  // band of their own in flow above the transcript, so the viewport starts
  // under them there too and every jump that lands a message at the top of
  // the view lands it in the open. The desktop keeps its floating corners:
  // its centred reading column clears them.
  const phoneLaneSlot = usePhoneLaneSlot();
  const noticeRoom = useRoomAboveTranscript(transcriptRegionRef, centered && !readOnly);
  const controlsInLane = isMobile && !centered && topLeft != null && phoneLaneSlot != null;
  const cornerBand = isMobile && !centered && ((topLeft != null && !controlsInLane) || topRight != null);
  // While the person types in the composer on a phone the keyboard is up and
  // the thread is a sliver above the composer (64 px at 320 by 568 with a
  // four-line draft), so the band steps aside, as the tab bar does
  // (Layout.tsx), and comes back when the composer's field lets go of focus.
  // Hidden rather than unmounted, so the controls keep their state. It goes
  // and comes back with the keyboard, which moves everything anyway; a thread
  // pinned to its end stays pinned (the viewport's resize re-pins). The
  // controls in the lane stay: the lane stays while typing (the sidebar icon
  // and the corner hold it), so hiding them would give the thread nothing.
  const [composerTyping, setComposerTyping] = useState(false);
  const cornerBandAside = cornerBand && keyboardOpen && composerTyping;
  // The desktop's floating corners (private-repo/1p/plans/ui-shell/, Phase 3 and B34). The
  // transcript keeps a clear band at its top so its first message never sits
  // under the floating chrome (the mock's .thread: 64px of top padding; the
  // phone has its lane or its band instead). The top-left cluster is the floating
  // row's chat controls pill (B34): 10px down, as the search pill and the
  // corner are, and 16px in (the mock's .chat-controls, which wins over B34's
  // 12px under B32), the chat list hidden or not: the sidebar icon stands on
  // the app rail, and comes over the page only beside tabs, below.
  // Beside tabs (squeezed) the chat is a narrow column, too narrow for floating controls to clear its content: the
  // controls stand centred in a band of their own in flow, as tall as the tabs band (the pages' header strip,
  // --subtab-height plus its 1px border), so the transcript starts under them and both sides line up, as on a phone
  // (private-repo/1p/plans/panels/ ruling 24; the 2026-10-13 shell live check, S6, found them over a card at rest).
  const squeezedBand = !!squeezed && !isMobile && !sidekickPanel && !centered && (topLeft != null || topRight != null);
  const desktopWindow = Boolean(usePresentation().desktop);
  const floatingCorners = !isMobile && !sidekickPanel && !centered && !squeezedBand && (topLeft != null || topRight != null);
  const topLeftClearsSidebarIcon = !isMobile && !sidekickPanel && (sidebarOff || sidebarHidden);
  // The composer's column, by composer.tsx's own rule: edge to edge (flat) on a phone, beside tabs, in the sidebar-
  // hidden embed and in the side panel once its chat has started; otherwise the centred 795px column. An Inbox entry
  // stays in its own column on desktop even when preview tabs hide the sidebar behind the Inbox modal.
  const composerFlat = entrySheet ? isMobile : sidebarHidden || !!squeezed || isMobile || (sidekickPanel && messageCount > 0);
  const entryColumnClass = entryAlign === "left" ? ENTRY_SHEET_PAGE_COLUMN_CLASS : ENTRY_SHEET_COLUMN_CLASS;
  const composerColumnClass = composerFlat ? "px-0 w-full" : compact ? "px-1 w-full" : entrySheet ? entryColumnClass : "px-3 w-full max-w-[795px] mx-auto";
  // An entry's reply box: a plain hairline-bordered field in the entry's column. A read-only entry has no box.
  const composerSheet = entrySheet && !readOnly ? entryAlign : null;
  // Share and the Chat settings gear (ChatControlsDock): in the strip beside the centred input where the thread is
  // wide enough for it on both sides (CHAT_STRIP_MIN_THREAD_PX), in the top-left ⋮'s menu wherever the input is edge
  // to edge or the thread is narrower. A read-only chat's note stands in the same column as the input would. The
  // controls in `topLeft` read where through this context and portal the strip into the dock's target.
  const composerAreaRef = useRef<HTMLDivElement>(null);
  const roomForChatStrip = useRoomForChatStrip(composerAreaRef);
  const chatControlsPlacement: ChatControlsPlacement = roomForChatStrip && !composerFlat && !compact ? "strip" : "menu";
  const [chatDockTarget, setChatDockTarget] = useState<HTMLDivElement | null>(null);
  const chatDock = useMemo(
    () => ({ placement: chatControlsPlacement, target: chatDockTarget }),
    [chatControlsPlacement, chatDockTarget],
  );

  return (
    <MessageCallbacksContext.Provider value={callbacks}>
    <ChatControlsDockContext.Provider value={chatDock}>
    <CompactLayoutContext.Provider value={!!squeezed}>
    <OutboardAvatarsContext.Provider value={outboardAvatarRoom}>
    <ComposerSheetContext.Provider value={composerSheet}>
    <HomeQuickActionsSlotContext.Provider value={homeQuickActionsSlot}>
    <HomeNoticesSlotContext.Provider value={noticeRoom >= MIN_HOME_NOTICE_ROOM_PX ? homeNoticesSlot : null}>
    <LatestTodoCallsContext.Provider value={latestTodoCallKeys}>
    <CurrentReplyContext.Provider value={latestAssistantMessageId}>
    <ThreadScrollControllerContext.Provider value={threadScrollController}>
    <HiddenSystemNoticesContext.Provider value={hiddenSystemNotices ?? NO_HIDDEN_NOTICES}>
    <CardActionSessionContext.Provider
      value={cardActionSession({
        sessionKey: runtimeSessionKey,
        readOnly: !!readOnly,
        hideModelControls: !!hideModelControls,
        damaged: !!damagedChat,
      })}
    >
    <WaitingCardContext.Provider value={waitingCard}>
    <PinnedPermissionsContext.Provider value={pinnedPermissions}>
    <NowProvider>
    <TeamChatRunsProvider sessionKey={runtimeSessionKey} agentId={composerAgentId || agentName}>
    <ThreadPrimitive.Root className="flex flex-col h-full">
    <ComposerPrimitive.AttachmentDropzone className={cn("dropzone-mesh flex flex-col flex-1 min-h-0 relative", entrySheet ? "justify-start" : "justify-center")}>
      {centered && !readOnly ? (
        <div
          ref={setHomeNoticesSlot}
          data-home-notices-slot
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-center px-3"
          style={{ height: noticeRoom }}
        />
      ) : null}
      {controlsInLane && phoneLaneSlot
        // The phone's lane (see controlsInLane): the controls in the lane's
        // middle, still children of the thread, so their state and context
        // are the thread's, as everywhere else.
        ? createPortal(
          <div data-thread-top-left className="pointer-events-none flex items-center gap-2">
            {topLeft}
          </div>,
          phoneLaneSlot,
        )
        : null}
      {squeezedBand ? (
        // The narrow chat's band (see squeezedBand). The sidebar icon floats at the page's top left, inside the
        // band's height, so it covers nothing either.
        <div
          data-thread-corner-band
          data-sidekick-drag={desktopWindow ? "" : undefined}
          className={cn(
            "pointer-events-none relative z-[60] flex h-[calc(var(--subtab-height)+1px)] shrink-0 items-center justify-center gap-2 px-3",
            // The corner (its bell and the tabs' toggle) floats over this column's top right when the tabs are on the
            // left: the centred controls keep its width clear (--shell-corner-w counts its 12px inset).
            tabsSide === "left" && "pr-[calc(var(--shell-corner-w,44px)+8px)]",
          )}
        >
          {topLeft != null && (
            <div data-thread-top-left data-sidekick-no-drag={desktopWindow ? "" : undefined} className="flex items-center gap-2">
              {topLeft}
            </div>
          )}
          {topRight != null && <div className="absolute right-3 flex items-center gap-2">{topRight}</div>}
        </div>
      ) : cornerBand ? (
        // The phone's band (see cornerBand): the same corners, in flow, at the
        // same inset from the top and the sides as the floating ones, and 4 px
        // under them before the transcript's edge so the panel's shadow never
        // lies on a clipped line.
        <div
          data-thread-corner-band
          className={cn(
            "pointer-events-none relative z-[60] flex shrink-0 items-center justify-between gap-2 px-3 pb-1 pt-2",
            cornerBandAside && "hidden",
          )}
        >
          <div className="flex items-center gap-2">{controlsInLane ? null : topLeft}</div>
          <div className="flex items-center gap-2">{topRight}</div>
        </div>
      ) : (
        <>
          {topLeft != null && !controlsInLane && (
            // Floats over the top-left of the chat. pointer-events-none so the
            // wrapper never absorbs clicks meant for the chat behind it -- only the
            // button inside (pointer-events-auto) is clickable.
            <div
              data-thread-top-left
              data-clears-sidebar-icon={topLeftClearsSidebarIcon ? "" : undefined}
              data-sidekick-no-drag={desktopWindow ? "" : undefined}
              className={cn(
                "pointer-events-none absolute top-2.5",
                // Beside tabs the chat is a narrow column: its controls sit at the column's centre, clear of the
                // sidebar icon. With the sidebar hidden (ribbon or Compact Sidebar), move right of the top-left toggle icon.
                squeezed ? "left-1/2 -translate-x-1/2" : topLeftClearsSidebarIcon ? "left-[50px]" : "left-4",
                "z-[60] flex items-center gap-2",
              )}
            >
              {topLeft}
            </div>
          )}
          {topRight != null && (
            <div className="pointer-events-none absolute right-3 top-2 z-20 flex items-center gap-2">
              {topRight}
            </div>
          )}
        </>
      )}
      <div
        ref={transcriptRegionRef}
        data-chat-transcript-region
        data-chat-top-fade={
          desktopWindow && !centered && !isMobile && !sidekickPanel
            ? squeezedBand
              ? "squeezed"
              : "full"
            : undefined
        }
        className={cn(
          "relative flex min-h-0 min-w-0 flex-col",
          !centered && "flex-1",
        )}
      >
        {/* At the top of the transcript, so on a phone it sits under the
            corner band rather than over the controls; on the desktop the
            region's top is the thread's, where it always was. */}
        {loadingOlder && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-[5] flex justify-center animate-[fade-in-soft_150ms_ease-out_300ms_both]" aria-hidden>
            <span className="flex items-center gap-2 rounded-full border border-border bg-background/90 px-3 py-1.5 shadow-sm">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
              <span className="text-xs text-muted-foreground">Loading older messages</span>
            </span>
          </div>
        )}
        {openedChatPending && (
          // The selected composer draws a 3px halo outside its own box. The
          // loading overlay, which takes presses, keeps clear of that top edge
          // by its own inset. It used to be a margin under the whole region,
          // dropped at the reveal: the viewport grew 4px in the reveal frame,
          // the browser clamped scrollTop by 4 and the thread moved down 4px
          // as it appeared (the operator, 2026-10-13). The region keeps one
          // height from the first frame to the reveal.
          <div className="absolute inset-x-0 top-0 bottom-1 z-[50]">
            <OpenedChatLoadingState
              overlay
              startedAt={historyLoadingStartedAt}
            />
          </div>
        )}
        <EntryNavigationNotice
          navigation={entryNavigation}
          targetMissing={navigationTargetMissing}
        />
        {sessionNotFound && messageCount > 0 && (
          <div className="mx-auto w-full max-w-[720px] px-4 pt-3">
            <Alert>
              <AlertCircle aria-hidden="true" />
              <AlertTitle>This chat is no longer available</AlertTitle>
              <AlertDescription>
                It may have been deleted or moved to Trash.
              </AlertDescription>
            </Alert>
          </div>
        )}
        <ThreadPrimitive.Viewport
          ref={viewportRef}
          className={cn(
            // overflow-anchor:none -- the follow system owns scrollTop. Native
            // scroll anchoring adjusts it upward when content reshapes above
            // the fold (reasoning card collapse mid-stream), which reads as an
            // operator scroll-up to the release latch.
            // No transition: its padding changes with the layout (squeezed
            // beside tabs, the floating corners) and layout is instant
            // (private-repo/1p/plans/panels/ B7). Animated, the padding swept the content
            // width across the outboard-avatar threshold mid-way, so every
            // operator row lost or gained its avatar row 160-260ms after a
            // tabs toggle, and a cold load could reveal mid-sweep.
            "flex min-h-0 flex-col [overflow-anchor:none]",
            // No native scrollbar and no gutter anywhere: the overlay scrollbar
            // below is drawn over the content and takes no room. The desktop
            // had a persistent 12 px native bar, "comfortably wide, grabbable"
            // (2 Jun 2026, 9388bd4c34), and a gutter its width on BOTH sides
            // to keep the column centred; but quiet scroll bars that take no
            // room are now the rule for any UI (operator, 25 Nov 2026, 15:26;
            // dev-skills/router-design), as the side panel already had
            // (operator, 2026-09-13: "make the scrollbar intelligent - fade
            // in/out etc, not taking up space"). The overlay's "wide" size
            // keeps the bar easy to grab. Where the padding was thinner than
            // that grab strip, it is 12 px, the list rows' padding, so the
            // strip never sits over text.
            "scrollbar-none overflow-y-auto",
            centered
              ? "p-0"
              : isMobile
                // The bottom keeps the pill row's room (THREAD_PILL_ROOM_CLASS):
                // at rest at its end the last footer sits above the "Start of
                // reply" and jump pills, never under them (DECISIONS 97).
                ? cn("px-[10px] pt-4", THREAD_PILL_ROOM_CLASS)
                : sidekickPanel
                ? "px-3 py-4"
                : squeezed
                // The narrow column keeps the pill row's room too: its last footer sat under the centred
                // "Start of reply" pill (the 2026-10-13 shell live check, S6).
                ? cn("overflow-x-hidden px-3 pt-4", THREAD_PILL_ROOM_CLASS)
                : compact
                  ? "px-3 py-4"
                  : entrySheet && entryAlign === "left"
                    ? "pl-10 pr-6 py-4"
                    : "p-4",
            // Sticky controls inside a message panel (such as ProgressLog's up-arrow)
            // stick relative to the viewport's inner padding box: clear the 38 px
            // jump-pill band without doubling the mobile/squeezed `pb-12` padding.
            isMobile || squeezed ? "[--thread-sticky-bottom:0.25rem]" : "[--thread-sticky-bottom:2rem]",
            // The clear band under the floating corners (see floatingCorners).
            floatingCorners && "pt-16",
            // While an opened chat settles, nothing in the transcript shows:
            // the loading overlay above paints no fill of its own, so the
            // page's wash runs unbroken behind the transcript and the composer.
            openedChatPending && "invisible",
          )}
          style={{ flexGrow: centered ? 0 : 1 }}
          // Our input-aware latch below is the sole owner of live content
          // following. assistant-ui keeps a separate `isAtBottom` flag which
          // can be stale after a programmatic pin; leaving its auto-scroll on
          // lets a new-message resize pull a deliberately scrolled-up reader
          // back down. Initialization remains enabled independently.
          autoScroll={false}
          scrollToBottomOnInitialize={!suppressAutoScroll}
          scrollToBottomOnRunStart={false}
        >
        <ThreadPrimitive.Empty>
          <EmptyStateTracker onChange={handleEmptyChange} />
          {/* During a voice call the orb is the surface. An opened session
              stays blank while its history is unconfirmed. Its overlay shows
              the Player One loader only after one second; the empty hint waits for
              useChatSync to confirm that the message count is zero. */}
          {damagedChat ? (
            <div className="mx-auto w-full max-w-[720px]">
              <DamagedChatCard damagedChat={damagedChat} sessionKey={runtimeSessionKey} />
            </div>
          ) : emptyNotice !== undefined ? (
            emptyNotice
          ) : navigationOwnsEmptyState ? null : sessionNotFound && !centered ? (
            missingSessionHint
          ) : !readOnly && voiceMode ? null : readOnly ? (
            emptyStatePending ? null : readOnlyEmptySessionHint
          ) : !centered && voiceSessionKey ? (
            emptyStatePending ? null : emptySessionHint
          ) : (
            welcomeMessage ?? emptySessionHint
          )}
          {/* The quick-action row lands here, under the greeting, on phones.
              `empty:hidden` keeps it out of the layout on every surface that
              portals nothing into it (desktop, an open chat, voice mode), so
              this reserves no space of its own. The greeting block above ends
              with its own bottom padding, which is the gap between the two. */}
          {!readOnly && (
            <div
              ref={setHomeQuickActionsSlot}
              data-home-quick-actions-slot
              className="w-full empty:hidden md:hidden"
            />
          )}
        </ThreadPrimitive.Empty>
        {/* Empty until older rows come in; then never a pixel (prepend-anchor.tsx). Its auto top margin takes the
            free space above the rows of a chat with older history (endAligned). */}
        <div ref={topRoomRef} data-thread-top-room aria-hidden className={cn("shrink-0", endAligned && "mt-auto")} />
        <div ref={contentRef} className={cn("space-y-4 w-full min-w-0", (compact || squeezed) ? "" : entrySheet && entryAlign === "left" ? "max-w-[720px]" : "max-w-[720px] mx-auto", centered ? "hidden" : (threadRevealed ? "chat-thread-reveal" : "invisible opacity-0"))}>

        {/* Only above rows: an empty thread draws its empty content instead, so nothing shows twice. */}
        {messageCount > 0 ? leading : null}
        <LoadOlderSentinel loadOlder={anchoredLoadOlder} rootRef={viewportRef} enabled={hasOlder && sentinelArmed} eager={sentinelEager} />
        <ThreadMessageList components={THREAD_ROWS} />
        {/* After the list, so the rows' own layout effects have run when the hold measures. */}
        <PrependAnchorKeeper viewportRef={viewportRef} topRoomRef={topRoomRef} active={prependHoldActive} makeRoom={makePrependRoom} onHeld={onPrependHeld} />
        <RemoteReplyWaitingLine />
        <StuckReplyLine />
        {/* Under the rows of a chat that has some; an empty one draws it in its empty content, above. */}
        {damagedChat && messageCount > 0 ? <DamagedChatCard damagedChat={damagedChat} sessionKey={runtimeSessionKey} /> : null}
        {/* The chat's cache: a countdown, then gone quiet or tidied up (A-1126-39). The page's own, never in the transcript. */}
        {!readOnly && runtimeSessionKey ? <CacheNoticeLine sessionKey={runtimeSessionKey} /> : null}
        {/* A share member's arrivals waiting for the person's choice (private-repo/1p/plans/shared-documents/ D27): here on a desktop, inside the observed content so the end stays pinned; in the composer on a phone. */}
        {!readOnly ? <WakeCardSlot sessionKey={runtimeSessionKey} placement="transcript" /> : null}
        {/* The operator's card for a turn blocked on it, here while the turn waits: its transcript entry lands only after (T-1207). */}
        {!readOnly && runtimeSessionKey ? <WaitingApprovalCards sessionKey={runtimeSessionKey} /> : null}
        {/* The free-floating compaction banner lived here until 2026-09-16.
            It was the last of the three loose chips: it owned the "a compaction
            is running" moment on its own, could not say who asked or what came
            of it, and had no durable identity, so it could not be the one
            component that covers a whole episode. The episode component renders
            from the durable entries, in the request's own transcript position
            (`CompactionEpisodeCard`, folded by `foldCompactionStatusLifecycle`).
            The live signal it used to read still exists and still matters -- it
            is what stands the agent's progress line down while a compaction
            runs -- it just no longer draws anything of its own. */}
        {!compact && !sidebarHidden && <div {...{ [GLIDE_IGNORE]: "" }} className="shrink-0" style={{ height: voiceMode ? 90 : 16, transition: "height 400ms ease-in-out" }} />}
        </div>
        {/* Room under the last message that a tab switch asked for; empty otherwise (reply-start-hold.ts). */}
        <div ref={spacerElRef} data-thread-spacer aria-hidden className="shrink-0" />
        </ThreadPrimitive.Viewport>
        <div ref={ghostLayerRef} data-thread-ghosts aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden" />
        {/* The overlay scrollbar: always on show on the phone; elsewhere it
            fades in while scrolling and out after, a desktop's width so it
            can be grabbed (the sidebar's own does the same). A surface that
            asks for no scrollbar gets none, as before. */}
        {(isMobile || !hideScrollbar) && (
          <OverlayScrollbar
            scrollRef={viewportRef}
            size="wide"
            alwaysVisible={isMobile}
            onScrollIntent={registerNavigationScrollIntent}
          />
        )}
      </div>

      {/* Desktop keeps the ribbons hanging off the bottom of the thread root.
          The phone band lives with the composer instead (below), so it needs no
          hand-tuned offset and no keyboard transform: it is positioned by the
          composer and follows it. */}
      {!isMobile && <ThreadRibbonBand active={ribbonsActive} placement="thread-bottom" />}
      <div ref={composerAreaRef} data-thread-composer-area className="relative shrink-0">
        <ThreadNavigationPills
          viewportRef={viewportRef}
          contentRef={contentRef}
          glideRef={glideRef}
          latestAssistantMessageId={latestAssistantMessageId}
          historyKey={historyKey}
          totalMessageCount={loadedHistoryMessageCount}
          onJumpToBottom={scrollToBottom}
          onJumpToReplyStart={scrollToLatestReplyStart}
          onScrollGesture={forwardNavigationScroll}
        />
        {hasAboveComposerSlot && (
          // Match the composer's width + position exactly (same flat/compact/
          // centred-max-width logic as composer.tsx) so the agent bar lines up
          // with the chat input.
          <div
            ref={aboveComposerRef}
            className={cn(
              // No layer of its own: the strip's avatars carry their own
              // z-index (above the composer root and the phone's ribbon band,
              // higher still on hover), and a stacking context here would cap
              // that lift.
              // The side panel is flat once the chat has started (composer.tsx, `flat`).
              "group/above-composer",
              composerColumnClass,
              // Keep AgentSlider mounted so its shared group request can
              // resolve in parallel, but hide its avatars until the transcript
              // overlay has gone.
              openedChatPending && "invisible pointer-events-none",
            )}
            aria-hidden={openedChatPending}
          >
            {!readOnly ? aboveComposer : null}
            {!readOnly && runtimeSessionKey ? (
              <WaitingPermissionCards
                waiting={waitingPermissionRequests}
                onResolved={markPermissionRequestResolved}
                flat={composerFlat}
              />
            ) : null}
            <ChatWaitingForResetLine />
          </div>
        )}
        {/* homeQuickActions gates the mobile quick-action row on the NEW-CHAT
            LANDING -- the keyless surface, same signal that shows the welcome
            hero. NOT `centered`: that's forced off on mobile (Index passes
            centerOnEmpty={...&& !isMobile}) so the phone uses the top-aligned
            layout, which would hide the row exactly where we want it. */}
        {/* The live telephone call banner: the call's facts, timer and Hang up,
            with the hint that typed text reaches the caller only through the
            agent's next spoken reply. Same slot and width as the compaction
            banner, so it stays in view however far the transcript is scrolled;
            sr-only (no flow space) while no telephone call is live. */}
        {!readOnly && runtimeSessionKey ? (
          <LiveTelephoneCallBanner
            sessionKey={runtimeSessionKey}
            // A layer on mobile for the same reason as the agent slider above:
            // the phone's ribbon band comes after the banner in tree order.
            className={cn(isMobile && "relative z-10", compact ? "max-w-full" : "max-w-[795px]")}
          />
        ) : null}
        {readOnly ? (
          <>
            {inboxEntry === true && queuedCount > 0 ? (
              <div className={cn(composerColumnClass, "mb-2")}>
                <div className="overflow-hidden rounded-2xl border border-border">
                  <QueuedMessagesPanel compact={compact} insideComposerFrame />
                </div>
              </div>
            ) : null}
            {readOnlyNotice === null ? null : (
              <div className="mx-auto w-full max-w-[795px] px-3 pb-3 text-center text-xs text-muted-foreground" role="note">
                {readOnlyNotice ?? "This Engram sleep session is read-only."}
              </div>
            )}
          </>
        ) : (
          // The wrapper hugs the composer and is what the phone's ribbon band is
          // positioned against: `bottom: calc(100% - 64px)` there reads as "the
          // composer's own height, less the drop". Positioned only on mobile, so
          // the desktop slot's painting order is untouched.
          <div
            className={isMobile ? "relative" : undefined}
            // Whether the composer's own field has focus (cornerBandAside); a
            // press on one of its buttons is not typing.
            onFocus={(event) => setComposerTyping(event.target instanceof HTMLTextAreaElement)}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!(next instanceof HTMLTextAreaElement && event.currentTarget.contains(next))) setComposerTyping(false);
            }}
          >
            {isMobile && <ThreadRibbonBand active={ribbonsActive} placement="above-composer" />}
            {voiceSetupNeed && !voiceMode && (
              <div className={composerColumnClass}>
                <VoiceSetupCard need={voiceSetupNeed} onDone={() => setVoiceSetupNeed(null)} />
              </div>
            )}
            <Composer extra={composerExtra} belowLeading={messageCount === 0 && !voiceSessionKey ? composerBelowLeading : undefined} footnote={centered ? composerFootnote : undefined} placeholder={placeholder} compact={compact} started={messageCount > 0} minRows={centered ? 2 : 1} onNewChat={onNewChat} onVoiceCall={onVoiceCall} voiceMode={voiceMode} onVoiceEnd={onVoiceEnd} hideAttachments={hideAttachments} hideSpeakBack={hideSpeakBack} hideVoiceCall={hideVoiceCall} hideVoiceMessage={hideVoiceMessage} hideModelControls={hideModelControls || damagedChat !== null} onSend={scrollToBottom} homeQuickActions={!voiceSessionKey && !hideQuickActions} keyboardOpen={keyboardOpen} draftSwitchKey={composerDraftSwitchKey} draftCarryOverRef={composerDraftCarryOverRef} liveDraftRef={composerLiveDraftRef} />
          </div>
        )}
        {/* The strip's place beside the input's right edge, laid over the composer's column (or the read-only note's,
            the same centred column) and never inside the composer. Share and the gear come from the top-left controls. */}
        <ChatControlsDock
          placement={chatControlsPlacement}
          columnClass={readOnly ? "px-3 w-full max-w-[795px] mx-auto" : composerColumnClass}
          readOnly={readOnly}
          onTarget={setChatDockTarget}
        />
      </div>
      {!readOnly && centered && centerFooter}

      {/* Voice orb -- absolute overlay, animates up from below. On a phone
          the panel's ground runs under the home indicator and its controls
          stand clear of it: the frame gives the page the home indicator's
          room while the panel is up, and places the panel over the room
          (`[data-voice-call-panel]`, mobile/phone-shell.css), whose rule
          outranks the `bottom-1` kept for a phone-sized page outside it. */}
      {!readOnly && voiceMode && (
        <div
          data-voice-call-panel
          className={cn(
            "absolute left-0 right-0 flex items-center justify-center z-40 pointer-events-none animate-[voice-orb-in_400ms_ease-out_both]",
            isMobile ? "bottom-1" : "bottom-3",
          )}
        >
          <div className="pointer-events-auto">
            <Suspense fallback={null}>
            <VoiceOrb
              size={isMobile ? Math.min(140, Math.round(window.innerWidth * 0.5)) : 200}
              autoStart
              onDisconnected={onVoiceEnd}
              onSetupNeeded={setVoiceSetupNeed}
              statusRight
              controlsBeside={isMobile}
              sessionKey={voiceSessionKey}
              agentId={agentName}
              onSessionCreated={onVoiceSessionCreated}
              onResponseActivityChange={setVoiceResponseActive}
              // Already-in-progress chat -> voice-bot greets with a short
              // "Listening." instead of the full connection line.
              resumed={messageCount > 0}
            />
            </Suspense>
          </div>
        </div>
      )}
    </ComposerPrimitive.AttachmentDropzone>
    </ThreadPrimitive.Root>
    </TeamChatRunsProvider>
    </NowProvider>
    </PinnedPermissionsContext.Provider>
    </WaitingCardContext.Provider>
    </CardActionSessionContext.Provider>
    </HiddenSystemNoticesContext.Provider>
    </ThreadScrollControllerContext.Provider>
    </CurrentReplyContext.Provider>
    </LatestTodoCallsContext.Provider>
    </HomeNoticesSlotContext.Provider>
    </HomeQuickActionsSlotContext.Provider>
    </ComposerSheetContext.Provider>
    </OutboardAvatarsContext.Provider>
    </CompactLayoutContext.Provider>
    </ChatControlsDockContext.Provider>
    </MessageCallbacksContext.Provider>
  );
};

export default Thread;
