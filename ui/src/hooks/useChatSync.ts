/**
 * Two-tier chat synchronisation hook.
 *
 * Tier 1 -- WebSocket streaming: a persistent, session-scoped subscription to
 *   `agent` events gives real-time text, tool status, and lifecycle updates.
 *   The subscription filters by `sessionKey` (not `runId`) so that follow-up
 *   runs from the runtime are picked up immediately without waiting for a poll.
 *
 * Tier 2 -- Cursor convergence: persisted `session.message` pushes update the
 *   thread immediately. Reconnects, structural events, and a quiet heartbeat
 *   use a server-issued lineage cursor to fetch only missing rows, promoting to
 *   one bounded recent-window reset only when the server proves a rewrite.
 *
 * Together these give live updates to any open chat window.
 *
 * Text animation: reply text arrives in steps, not per character. To avoid
 * visible text "jumps", new characters are revealed progressively using
 * requestAnimationFrame between runtime events, at a pace that follows the
 * backlog (lib/stream-reveal) so the screen never falls behind a fast model.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AUTO_MODEL_PINNED_REASON, readModelInitiatedBy, type ModelInitiatedBy } from "@/lib/modelInitiatedBy";
import { readModelChosenBy, type ModelChosenBy } from "@/lib/modelChosenBy";
import { readDamagedChat, readDamagedChatRefusal, type DamagedChat } from "@/lib/damaged-chat";
import {
  readRepinNotice,
  readRouteDecision,
  readTemporaryFallback,
  sameRepinNotice,
  sameRouteDecision,
  sameTemporaryFallback,
  type RepinNotice,
  type RouteDecisionInfo,
  type TemporaryFallbackNotice,
} from "@/lib/chatModelNotices";
import { toast } from "sonner";
import { HELD_WORD_MS, REVEAL_DEFAULT_FRAME_MS, nextRevealLength, wholeWordsLength } from "@/lib/stream-reveal";
import { isStopCommandAnswer } from "@/lib/stop-command-answer";
import { isStopCommandText } from "@/lib/stop-command-text";
import { stillJoining, useJoiningQueueRows, withJoiningRows } from "@/hooks/useJoiningQueueRows";
import { useStoppedReplies } from "@/hooks/useStoppedReplies";
import { useGateway } from "@/gateway/hooks";
import type { GatewayClient } from "@/gateway/client";
import type { ResponseFrame } from "@/gateway/types";
import { GatewayRequestError } from "@/gateway/requestError";
import { noteChatPoolMayHaveChanged } from "@/gateway/chatPoolChanges";
import { subscribeModelCatalogRevision } from "@/gateway/modelCatalogRevision";
import { readTranscriptSeed, storeTranscriptSeed } from "@/gateway/transcriptSeedCache";
import {
  CHAT_OPEN_HISTORY_LIMIT,
  acquireSessionMessageSubscriptionLease,
  claimEarlyChatOpen,
  releaseSessionMessageSubscription,
  type EarlyChatOpenClaim,
} from "@/gateway/chatOpenCoordinator";
import type {
  AssistantUsageAccounting,
  ChatContentBlock,
  RawChatMessage,
} from "@/lib/message-converter";
import {
  classifyHiddenSyntheticInput,
  mapRawChatMessages,
} from "@/lib/message-converter";
import type { TransformAssistantText } from "@/components/assistant-ui/AgentRuntimeProvider";
import type { LiveCompaction } from "@/lib/compaction-episode";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { isCompactionRequestText } from "@/components/chat/CompactionRunningIndicator";
import { useDamagedChat } from "./useDamagedChat";
import { readCompactingActivity, useLiveCompaction } from "./useLiveCompaction";
import {
  appendAttachmentManifest,
  buildAttachmentManifestRefs,
  buildSignedMediaFileUrl,
  buildSignedWorkspaceFileUrl,
  extractAttachmentManifest,
  uploadChatAttachment,
  type ChatAttachmentRef,
  type ChatAttachmentUploadCheckpoint,
} from "@/lib/chat-attachment-store";
import { buildAttachmentContentBlock, hydrateMediaPathBlocks, rebuildManifestRowContent } from "@/lib/chat-attachment-row";
import { chatDebug } from "@/lib/chat-debug";
import { closeStreamText, isLateFrameOfClosedMessage, type ClosedStreamText } from "@/lib/late-stream-frame";
import { isOverlayDurable, isOverlayEmpty, type LiveOverlay } from "@/lib/overlay-durable";
import { findForeignInterruption } from "@/lib/interruption-row";
import { mergeLiveReply } from "@/lib/live-reply-merge";
import { captureStoppedReply, drawStoppedReplies, indexBelowStoppedReply, type StoppedReply } from "@/lib/stopped-replies";
import {
  classifyPostEndActivity,
  STALE_POST_END_ACTIVITY_MS,
  type ClearedRun,
} from "@/lib/stale-post-end-activity";
import { pastedEveryShareLink } from "@/lib/pasted-share-links";
import { unwrapToolsLoadCall } from "@/lib/tools-loaded";
import { toGatewayAttachment, type GatewayAttachment } from "@/lib/gateway-attachment";
import type { UiResponseEnvelope } from "@/components/ui-cards/host/uiResponse";
import { pressRefusalCode, pressRefusalReason, reportPressOutcome } from "@/components/ui-cards/chat/pressOutcomes";
import { getVoiceMediaStore } from "@/lib/voice-media-store";
import {
  clearLegacyBrowserChatQueues,
  clearVoiceJobUploadInFlight,
  computeReorderedQueueIds,
  emptyQueueSnapshot,
  isDuplicateMessageIdError,
  isServerQueueItemInFlight,
  markVoiceJobUploadInFlight,
  normalizeQueueSnapshot,
  SendPreAcceptError,
  shouldApplyQueueSnapshot,
  splitSessionSettingsPatch,
  type ComposerQueueWaitReason,
  type QueuePauseReason,
  type QueueSnapshot,
  type ServerComposerQueueItem,
  type ServerComposerQueueItemState,
} from "@/lib/server-composer-queue";
import { readReplyStuck, type ReplyStuck } from "@/lib/reply-stuck";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AgentEventPayload {
  runId: string;
  stream: string;
  seq?: number;
  sessionKey?: string;
  data?: {
    text?: string;
    delta?: string;
    phase?: string;
    /** A `compaction` frame names the episode it is for, once the runtime puts it there: the id the announcement and the
     *  entries carry, which names the live record at once (`hooks/useLiveCompaction.ts`). */
    episodeId?: string;
    error?: unknown;
    modelFailure?: unknown;
    /** Tool result/end frames carry `isError` (boolean); the runtime never
     *  emits `error` on these, so the tool-completion handler reads this. */
    isError?: boolean;
    name?: string;
    toolCallId?: string;
    args?: Record<string, unknown>;
    result?: unknown;
    partialResult?: unknown;
    /** Validated descriptors retained by the runtime when ordinary tool
     *  result details are hidden at non-full verbosity. */
    teamChatMessages?: unknown[];
    /** What a `tools_load` attached, retained the same way, so the progress
     *  line can name each tool as soon as the call returns. */
    toolsLoaded?: { loaded?: string[]; toolsets?: string[] };
    /** Lifecycle `error` frames: attempt-level failover error while the
     *  runtime's model-fallback loop retries under the same runId -- not the
     *  run's outcome. */
    fallbackPending?: boolean;
    /** Lifecycle `fallback` frames: the model that actually answered, and
     *  whether it was sticky-promoted to the session selection. */
    promoted?: boolean;
    activeProvider?: string;
    activeModel?: string;
    selectedProvider?: string;
    selectedModel?: string;
    reasonSummary?: string;
    /** Compaction `end` frames: whether the compaction actually reduced the
     *  thread, as opposed to being skipped, cancelled or failed. */
    completed?: boolean;
  };
}

interface ActiveTool {
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  done: boolean;
}

export interface ToolEventInfo {
  toolName: string;
  toolCallId: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}

export interface RunCompleteInfo {
  sessionKey: string;
  runId: string;
  messages: RawChatMessage[];
  success: boolean;
  /** When success is false, the error text from the lifecycle event (if available). */
  error?: string;
  modelFailure?: unknown;
}

export interface UseChatSyncOptions {
  /** Seed messages from SessionContext to avoid a redundant first fetch. */
  initialMessages?: RawChatMessage[];
  /** Quiet cursor-heartbeat interval in ms. Default 60000. */
  pollIntervalMs?: number;
  /** Agent ID for the runtime request. */
  agentId?: string;
  /** Whose workspace a recording is uploaded to, when not `agentId`'s: an agent on another instance has none here. */
  uploadAgentId?: string;
  /**
   * This chat's agent runs on another instance (`isRemoteAgent`, asked by the
   * caller). Its messages go through `chat.send`, which owns that branch in the
   * gateway, and no local run is started for them.
   */
  remoteAgent?: boolean;
  /**
   * This chat is one another instance started with a LOCAL agent
   * (`isA2aHostedSessionKey` and a local agent, asked by the caller). The owner
   * of this instance talks to their agent in it: every message of theirs, idle
   * or mid-run, goes through the session-input transport (`chat.appendMessage`
   * with `startTurn`), the one door the runtime stamps as the owner's, which
   * decides there whether it starts a turn or joins the one running. Never
   * `agent` and never `chat.send`: both refuse a local person in such a chat,
   * so neither a plain send nor a steer has anywhere else to go.
   */
  hostedChat?: boolean;
  /**
   * This page is a window with one item of the chat, a card or a to-do list, and
   * not the chat. It gets the chat's messages without counting as someone
   * looking at the chat, so a reply still alerts: it subscribes with the mark
   * that says so, and never opens the chat (`sessions.messages.open`), which
   * would subscribe it as a reader. Fixed for the life of the mount.
   */
  itemWindow?: boolean;
  /** Optional streaming text transform (e.g. strip artifact blocks). May have side effects -- only called from event handlers, never during render. */
  transformAssistantText?: TransformAssistantText;
  /** Pure text-only transform for server history messages. Called inside useMemo (render phase) so it MUST NOT trigger state updates. Falls back to transformAssistantText when not provided. */
  stripAssistantText?: (text: string) => string;
  /** Fires when a tool call completes (phase=end/result). */
  onToolComplete?: (info: ToolEventInfo) => void;
  /** Fires when a run completes (lifecycle:end). */
  onRunComplete?: (info: RunCompleteInfo) => void;
  /** Restores user-visible text after the runtime rejects an oversized inline turn. */
  onInlineUserTurnRejected?: (text: string) => void;
  /**
   * The runtime refused the owner's message in a `hostedChat` for good
   * (`no_return_channel`: the chat's agent is sandboxed, so its answer would be
   * read on the other side). `sentence` is the runtime's own, for the caller to
   * show as written. The message itself goes back to the person the way an
   * inline rejection does (`onInlineUserTurnRejected`).
   */
  onHostedOwnerRefused?: (refusal: { sessionKey: string; sentence: string }) => void;
  /** Called when a queued `session-settings` barrier is removed or disappears
   *  from the server queue (locally or from another device) so the picker can
   *  revert its pending selection. */
  onQueuedSessionSettingsRemoved?: () => void;
  /** Called when the last queued `session-settings` barrier went into the chat. */
  onQueuedSessionSettingsApplied?: () => void;
}

export interface RpcAttachment {
  mimeType: string;
  content?: string;  // base64 when forwarded to the runtime
  /** IndexedDB media job. The binary never enters localStorage or the WebSocket. */
  localVoiceJobId?: string;
  fileName?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
  url?: string;
  /** Identifies recordings whose transcript is produced by the voice-send pipeline. */
  origin?: "voice-recorder";
}

/**
 * Transient in-memory optimistic preview of a send the server has not taken
 * yet. Never persisted to localStorage: busy/queued messages live on the server
 * via `chat.queue.*` (T-1214).
 *
 * - An ordinary idle send (`agent` or idle `chat.send`) carries `preview`, drawn
 *   in the timeline until its positive-sequence transcript row arrives.
 * - A send while the chat is busy carries `queueItem` instead, drawn as a queue
 *   row from the moment the composer empties until the server's own row for the
 *   same id takes its place, or the enqueue is refused. Display only: the server
 *   still owns the queue, and this row is never stored, re-sent, edited or
 *   removed.
 */
interface OptimisticIdleSend {
  id: string;
  sessionKey: string;
  text: string;
  preview?: RawChatMessage;
  previewAfterSeq?: number;
  previewAfterMessageId?: string;
  previewStartsTimeline?: boolean;
  previewAnchorPending?: boolean;
  /** The stopped reply it was sent after, whose rows can still land: it goes under them. */
  previewBelowStopped?: StoppedReply;
  /** The queue row the server will list for this send, as it will list it (state `queued`). */
  queueItem?: ServerComposerQueueItem;
}

export type QueuedChatMessagePreview = {
  kind: "message";
  id: string;
  preview: RawChatMessage;
  /** Raw editable text for edit-in-place when distinct from preview display text. */
  editText?: string;
  /** Authoritative server item state (`queued`, `delivering`, `steered`, `next_turn`, `read`, `paused`, `failed`, `preprocessing`). */
  state?: ServerComposerQueueItemState;
  /** "delivering" = server-owned delivery awaiting its durable transcript row. */
  status?: "delivering";
  /** A delivery problem the person should see: shown as a warning. */
  deliveryIssue?: string;
  /** The problem lies in the attached file, so another file can help. */
  attachmentAtFault?: true;
  /** It can't join the running reply: it goes as a turn of its own once that ends. */
  ownTurn?: true;
  /** Beside `ownTurn`: this message's own reply has started, so the running reply is its own. */
  ownTurnStarted?: true;
  /** Why this message waits on a command-line backend (`other_chat` or `after_reply`). */
  waitReason?: ServerComposerQueueItem["waitReason"];
  /** The server still owns a cancellable queued or preprocessing delivery. */
  cancellable?: boolean;
  /** True while the server allows editing this item before delivery starts. */
  editable?: boolean;
  /** The running turn has read it: Remove can no longer take it back. */
  agentRead?: boolean;
  /** Specialised work that is happening before the agent turn can start. */
  processingKind?: "audio";
  /** Sent, but the server has not listed it yet: shown at once, with nothing to act on until the server's row takes its place. */
  pending?: true;
} | {
  kind: "session-settings";
  id: string;
  patch: Record<string, unknown>;
  /** "applying" = the turn ended and sessions.patch is in flight. */
  status?: "applying";
  /** Why the server could not apply it: the queue stands still until the person acts. */
  deliveryIssue?: string;
};

/** The queue panel's row for one server queue item. A pending row goes through
 * the same mapping, so the server's row that takes its place draws the same. */
function queuedChatMessagePreviewOf(item: ServerComposerQueueItem): QueuedChatMessagePreview {
  if (item.kind === "session-settings") {
    return {
      kind: "session-settings",
      id: item.idempotencyKey,
      patch: item.patch ?? {},
      status: item.state === "applying" ? "applying" : undefined,
      ...(item.deliveryIssue ? { deliveryIssue: item.deliveryIssue } : {}),
    };
  }
  const extracted = item.text ? extractAttachmentManifest(item.text) : { text: "", attachments: [] };
  const previewText = item.displayText ?? extracted.text;
  const seenRefs = new Set(
    (item.attachments ?? [])
      .filter((att) => att.workspaceId && att.path)
      .map((att) => `${att.workspaceId}:${att.path}`),
  );
  const previewAttachments = [
    ...(item.attachments ?? []),
    ...extracted.attachments.filter(
      (att) => !(att.workspaceId && att.path && seenRefs.has(`${att.workspaceId}:${att.path}`)),
    ),
  ];
  const preview = buildOptimisticUserMessage(item.idempotencyKey, previewText, previewAttachments);
  const editText = extracted.text || previewText;
  const deliveryIssue = item.deliveryIssue;
  return {
    kind: "message",
    id: item.idempotencyKey,
    preview,
    editText,
    state: item.state,
    status: isServerQueueItemInFlight(item) ? "delivering" : undefined,
    deliveryIssue,
    ...(item.attachmentAtFault ? { attachmentAtFault: true as const } : {}),
    ...(item.ownTurn ? { ownTurn: true as const } : {}),
    ...(item.ownTurnStarted ? { ownTurnStarted: true as const } : {}),
    ...(item.waitReason ? { waitReason: item.waitReason } : {}),
    cancellable: item.cancellable,
    editable: item.editable,
    ...(item.agentRead || item.state === "read" ? { agentRead: true } : {}),
    ...(item.processingKind ? { processingKind: item.processingKind } : {}),
  };
}

/** What `chat.queue.enqueue` carries beside the text: inline image or audio
 * bytes, and recorded voice notes. Paperclip files travel in the text's manifest. */
function queueGatewayAttachments(attachments: RpcAttachment[] | undefined): GatewayAttachment[] {
  return (attachments ?? [])
    .filter((att) =>
      (att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/"))) ||
      (att.mimeType.startsWith("audio/") &&
        att.origin === "voice-recorder" &&
        att.workspaceId &&
        att.path),
    )
    .map(toGatewayAttachment);
}

/** The row the server lists for a send it has just been handed, as the
 * runtime's `buildComposerQueueSnapshot` lists a new row: state `queued`, the
 * trimmed `displayText`, the attachments without their bytes. Not editable or
 * removable: the server does not hold it yet. */
function pendingQueueItemOf(params: {
  id: string;
  text: string;
  displayText?: string;
  attachments: GatewayAttachment[];
}): ServerComposerQueueItem {
  const now = Date.now();
  const displayText = params.displayText?.trim();
  return {
    deliveryId: params.id,
    idempotencyKey: params.id,
    kind: "message",
    state: "queued",
    text: params.text,
    ...(displayText ? { displayText } : {}),
    ...(params.attachments.length > 0
      ? {
          attachments: params.attachments.map((attachment) => {
            const listed: NonNullable<ServerComposerQueueItem["attachments"]>[number] = { ...attachment };
            delete listed.content;
            return listed;
          }),
        }
      : {}),
    cancellable: false,
    editable: false,
    agentRead: false,
    createdAt: now,
    updatedAt: now,
  };
}

/** The picks the server says it stored with a message it took. */
export interface AppliedPicks {
  appliedOverrides: string[];
}

/**
 * "refused": the server put no message into the chat and stored none of its picks. Either the chat already shows why, or
 * it was a stop with nothing to start.
 */
export type SendOutcome = "refused" | AppliedPicks | void;

/** What an accepted send answered about its picks; undefined from a server that says nothing, which stored them all. */
function readAppliedPicks(payload: unknown): AppliedPicks | undefined {
  const names = (payload as { appliedOverrides?: unknown } | undefined)?.appliedOverrides;
  return Array.isArray(names) ? { appliedOverrides: names.filter((name) => typeof name === "string") } : undefined;
}

export interface SendMessageOptions {
  suppressPreview?: boolean;
  /** Session-mode overrides forwarded with the message so a brand-new session
   *  is born in the chosen mode. Only set on the first message of a new chat. */
  sessionOverrides?: Record<string, unknown>;
  /** A card press: the envelope the runtime reads beside the message (private-repo/1p/plans/ui-cards/details/build-seams.md S5). */
  uiResponse?: UiResponseEnvelope;
  /** The text is what stood in the composer when the person sent it: never text the page sends for someone, such as a
   *  notification's prompt, a card's action or a page's own request. */
  typedInComposer?: boolean;
  /** Kept for voice-recorder hand-off compatibility: voice recordings stay in
   *  IndexedDB until the server accepts the upload + enqueue. */
  requireDurableOutbox?: boolean;
}

export interface CooldownWaitInfo {
  /** ISO 8601 timestamp when the cooled account resets. */
  until: string;
  /** Accounts-page display name for the cooled account (never a raw profile id). */
  account?: string;
  /** Number of queued inputs waiting on the session. */
  queuedCount: number;
  outage?: true;
  hideSwitchModel?: true;
  formatClock?: (until: number) => string;
  onRunNow?: () => void;
}

export interface UseChatSyncResult {
  messages: RawChatMessage[];
  queuedMessages: QueuedChatMessagePreview[];
  queuedCount: number;
  /**
   * Joining queue rows whose durable bubble has landed in `serverMessages` and is waiting for `@assistant-ui/store`
   * to publish it to `ThreadMessageList`. Empty outside that brief hand-off window.
   */
  awaitingBubbleItems?: QueuedChatMessagePreview[];
  isRunning: boolean;
  /**
   * A compaction is in flight for this session RIGHT NOW.
   *
   * Driven by the tab's live compaction record (`hooks/useLiveCompaction.ts`) rather
   * than by the durable status entry. The durable entry is written to the transcript
   * when compaction starts, but the browser typically only sees it in the post-run
   * snapshot -- by which time its terminal pair has arrived too, so a compaction
   * that took 79 seconds rendered as though it never happened. The record is the
   * live signal: this tab's own `/compact` from the moment it is sent, an episode the
   * runtime has announced, a compacting frame, or the chat's activity saying one is
   * under way, until its end. It is the only flag, so it ends with the record. The
   * chat shows no working state while it holds (no running swarm, no progress line,
   * no empty reply), and Stop reads "Compacting".
   */
  isCompacting: boolean;
  /**
   * The compaction the thread draws as a card from live signals while its durable
   * entries are late (`hooks/useLiveCompaction.ts`), once it has waited out its
   * hold; null when there is none. The converter adds it as one more status row.
   */
  liveCompaction: LiveCompaction | null;
  /**
   * The runtime says this chat's turn has made no progress for its stuck
   * threshold (#778): the thread shows a quiet "looks stuck" line pointing at
   * Stop. Read from `chat.activity` (the watchdog probe already asks it while a
   * run is silent, and `chat.reply.stuck` asks it at once), and dropped the
   * moment any live event for the chat arrives or the run stops. Nothing here
   * stops the turn. "starting" when the turn has not made its first request yet.
   */
  replyStuck: ReplyStuck;
  /** True when the server reported that this session does not exist
   *  (`session_not_found` / `"No session for ..."`). Polling has stopped for
   *  this session key until the key changes or the session becomes active. */
  sessionNotFound: boolean;
  /** The runtime can't read this chat's stored settings, so it won't run it (lib/damaged-chat.ts); null otherwise. */
  damagedChat: DamagedChat | null;
  /** True until the first history fetch for this session resolves. Lets the
   *  Thread drive its open skeleton off the single authoritative loader instead
   *  of a separate seed fetch in SessionContext. */
  isLoadingHistory: boolean;
  /** True only after the first authoritative history and subscription boundary
   *  has completed. Unlike `isLoadingHistory`, this is false for seeded
   *  sessions until the server baseline is confirmed. */
  initialHistoryReady: boolean;
  /** True when this mount painted from the revisit transcript cache. Those
   *  rows are the full-fidelity tail rendered moments ago, so the thread can
   *  reveal without the settle heuristic. False for `initialMessages` seeds,
   *  whose lossy rows churn when the authoritative page lands. */
  seededFromRevisitCache: boolean;
  isQueuePaused: boolean;
  queuePauseReason: QueuePauseReason | null;
  /** Present when this chat is waiting on a command-line backend (`other_chat` or `after_reply`), else null. */
  cliWaitReason: ComposerQueueWaitReason | null;
  /** True while the WebSocket is disconnected and queued items cannot be mutated live. */
  isQueueReconnecting: boolean;
  /** Session-level model override (provider/model) from the server, if any. */
  modelOverride: string | null;
  /** Who pinned it when it was not the operator: an agent, or Auto. */
  modelInitiatedBy: ModelInitiatedBy | null;
  /** What chose the pinned model, from the session's own record (lib/modelChosenBy.ts); null when it follows routing. */
  modelChosenBy: ModelChosenBy | null;
  /** EFFECTIVE session thinking level from the server (override or resolved default). */
  sessionThinkingLevel: string | null;
  /** Whether the effective thinking level is an explicit session override. */
  sessionThinkingLevelIsOverride: boolean | null;
  /** Which tier of the thinking ladder answered ("session", "entry", a default tier); null on old runtimes. */
  sessionThinkingLevelSource: string | null;
  /** The session's route: each chain entry's own thinking level keyed by provider/model; null when none. */
  sessionRouteThinking: Record<string, string> | null;
  /** Session fast-mode override from the server, if set. */
  sessionFastMode: boolean | null;
  /**
   * Until when this chat still expects a reply from another instance, as the
   * runtime holds it; null when it expects none. A send opens it, Stop closes
   * it, and nothing fires when it passes, so a reader compares it with now.
   */
  a2aRepliesAllowedUntil: number | null;
  /** Transient fallback in effect: the selected model could not answer and
   *  runs are landing on `active`. Null when selection and runtime agree. */
  sessionModelFallback: SessionModelFallback | null;
  /** Additive routeDecision from chat.activity (Unified Routing Phase 2). */
  sessionRouteDecision: RouteDecisionInfo | null;
  /** Additive per-turn temporaryFallback from chat.activity. */
  sessionTemporaryFallback: TemporaryFallbackNotice | null;
  /** Additive one-time repinNotice from chat.activity. */
  sessionRepinNotice: RepinNotice | null;
  /** Account cooldown wait state while the session waits for reset (`active: false`). */
  cooldownWait: CooldownWaitInfo | null;
  /** Advance newest-applied-wins settings generation when a direct sessions.patch
   *  succeeds so an out-of-order chat.activity poll never reverts an applied pick. */
  notifyDirectSessionSettingsApplied: (applied: {
    modelOverride?: string | null;
    thinkingLevel?: string | null;
    thinkingLevelIsOverride?: boolean | null;
    thinkingLevelSource?: string | null;
    fastMode?: boolean | null;
    cooldownWaitCleared?: boolean;
  }) => void;
  /** How the chat's own accounts bill, per provider (chat.activity); empty when not known. */
  sessionAccountBilling: SessionAccountBilling[];
  /** True once this session's own settings have been read from the server without `settingsUnknown` or `damagedChat`. */
  sessionSettingsRead: boolean;
  /** True when older history exists before the oldest currently-loaded message. */
  hasMoreOlder: boolean;
  /** Fetch and prepend the next older page via chat.history.page. Resolves to
   *  the number of older messages prepended (0 if none / at start of history). */
  loadOlder: () => Promise<number>;
  /** Install one bounded history window around an exact transcript entry.
   * The window is render-only and never advances the authoritative pager. */
  loadEntryWindow: (target: EntryWindowTarget) => Promise<EntryWindowResult>;
  /** Remove the render-only deep-link window and invalidate any pending fetch. */
  clearEntryWindow: () => void;
  sendMessage: (
    text: string,
    extraSystemPrompt?: string,
    attachments?: RpcAttachment[],
    displayText?: string,
    options?: SendMessageOptions,
  ) => Promise<SendOutcome>;
  /** Insert a settings boundary when a run or queue is active. Returns false
   *  when there is nothing to queue; otherwise whether the server took it. It
   *  goes in line with the chat's messages, so one sent after it stays behind it. */
  enqueueSessionSettingsChange: (patch: Record<string, unknown>, sessionKey?: string) => false | Promise<boolean>;
  /** What a settings change made now has to wait behind, in the queue: a change that waits there and would overwrite it,
   *  or the chat's first message, which is still on its way in and would run on it. */
  settingsChangeMustQueue: () => "settings" | "first-message" | null;
  /** Retract a queued settings change; false when there was nothing waiting. */
  cancelSessionSettingsChange: () => boolean;
  removeQueuedMessage: (id: string) => void;
  updateQueuedMessage: (id: string, text: string, displayText?: string) => Promise<boolean>;
  moveQueuedMessage: (id: string, targetId: string) => void;
  clearQueuedMessages: () => void;
  editingQueuedId: string | null;
  startEditingQueued: (id: string) => void;
  stopEditingQueued: () => void;
  pauseQueue: () => void;
  resumeQueue: (id?: string) => void;
  cancelRun: () => Promise<void>;
}

export type EntryWindowTarget = {
  entryId: string;
  entryTs?: number;
};

export type EntryWindowResult =
  | { state: "found"; resolvedTarget: EntryWindowTarget }
  | {
      state: "summarised";
      compaction: { operationId: string; compactionEntryId: string };
    }
  | { state: "gone"; reason?: string }
  | { state: "unindexed"; reason?: string };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** One shared empty list for every "there is nothing here" reset.
 *
 * A fresh `[]` is a state CHANGE to React (`Object.is([], [])` is false), so
 * clearing a list that is already empty re-rendered the chat, re-ran the
 * transcript merge and re-converted the thread for nothing -- invisibly, on an
 * empty chat, as fast as whatever asked for the reset. One constant makes the
 * repeat a genuine no-op and leaves the first, real clear exactly as it was. */
const NO_MESSAGES: RawChatMessage[] = [];
const EMPTY_QUEUED_PREVIEWS: QueuedChatMessagePreview[] = [];

// Backstop heartbeat interval. Targeted WebSocket events carry durable message
// bodies, while the session-index feed signals structural mutations. Reconnects
// reconcile immediately, so this cursor request is only a safety net for a
// silently dropped event and should normally return metadata only.
const DEFAULT_POLL_INTERVAL = 60_000;
const POLL_BACKOFF_MAX = 120_000;
const QUEUED_SEND_GRACE_MS = 1_000;
const AUTO_CONTINUATION_PENDING_TIMEOUT_MS = 120_000;
const MUTATION_RECONCILE_DELAY_MS = 300;
const RUNNING_APPEND_RECONCILE_DELAY_MS = 600;
const ACTIVITY_RECONCILE_DELAY_MS = 1_250;
const ACTIVITY_RECONCILE_SILENCE_MS = 3_500;
const WATCHDOG_ACTIVITY_PROBE_INTERVAL_MS = 15_000;
const LIVE_TEAM_CHAT_MESSAGE_PREFIX = "live-team-chat:";
/** Page size for server-backed load-older (chat.history.page). */
const OLDER_PAGE_SIZE = 100;

/** How many recent messages the initial load or a proven structural reset pulls.
 *  The thread only renders the last INITIAL_WINDOW (50); older history is virtual-
 *  paged in on demand via chat.history.page (load-older). 175 gives a comfortable
 *  scroll buffer while keeping the exceptional reset bounded. */
const HISTORY_FETCH_LIMIT = CHAT_OPEN_HISTORY_LIMIT;
/** How long after a read that could not say what the chat's settings are
 *  (`settingsUnknown`) the hook reads them once more. */
const SETTINGS_REREAD_DELAY_MS = 1000;


// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** "Selected X, running on Y" — the runtime's transient-fallback notice state
 *  (chat.activity `modelFallback`). Both refs are "provider/model" strings. */
/** How one of the chat's own accounts bills, for its provider (chat.activity `accountBilling`): the account its next
 *  turn runs on, then the one its last turn ran on. The chip's "Pay per use" note reads the row for the provider of the
 *  model it shows, so a turn that moved from a plan sign-in onto the same provider's key says so (T-cbf778d4a8f4). */
export interface SessionAccountBilling {
  provider: string;
  /** Set where the phrase is one model's (a router's per-model billing): the row then speaks for that model only. */
  model?: string;
  billing: string;
}

const NO_ACCOUNT_BILLING: SessionAccountBilling[] = [];

/** The accounts' billing rows off a chat.activity payload; malformed rows are dropped. */
export function normalizeAccountBilling(value: unknown): SessionAccountBilling[] {
  if (!Array.isArray(value)) return NO_ACCOUNT_BILLING;
  const rows = value.flatMap((row): SessionAccountBilling[] => {
    const r = row && typeof row === "object" ? (row as Record<string, unknown>) : null;
    if (!r || typeof r.provider !== "string" || !r.provider || typeof r.billing !== "string" || !r.billing) return [];
    const model = typeof r.model === "string" && r.model ? { model: r.model } : {};
    return [{ provider: r.provider, ...model, billing: r.billing }];
  });
  return rows.length > 0 ? rows : NO_ACCOUNT_BILLING;
}

function sameAccountBilling(left: SessionAccountBilling[], right: SessionAccountBilling[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (row, i) =>
        row.provider === right[i]?.provider && row.model === right[i]?.model && row.billing === right[i]?.billing,
    )
  );
}

export interface SessionModelFallback {
  selected: string;
  active: string;
  reason: string | null;
}

function sameModelFallback(
  left: SessionModelFallback | null,
  right: SessionModelFallback | null,
): boolean {
  if (!left || !right) return left === right;
  return left.selected === right.selected && left.active === right.active && left.reason === right.reason;
}

/** How a settings-only read of chat.activity treats the fallback notice. */
interface SessionSettingsRefreshOptions {
  /** The read follows a run that ended without falling back: the snapshot's
   *  notice, none included, replaces the one on screen. */
  replaceFallback?: boolean;
}

function normalizeModelFallback(value: unknown): SessionModelFallback | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (typeof r.selected !== "string" || typeof r.active !== "string") return null;
  if (!r.selected || !r.active || r.selected === r.active) return null;
  return {
    selected: r.selected,
    active: r.active,
    reason: typeof r.reason === "string" && r.reason ? r.reason : null,
  };
}

interface FetchHistoryResult {
  messages: RawChatMessage[];
  /** The runtime had no readable transcript YET (brand-new chat whose first
   *  turn has not flushed). The empty snapshot is legitimate but temporary, so
   *  the caller arms a one-shot recovery rather than treating it as settled. */
  sessionPending?: boolean;
  /** Server proved nothing older renders (`hasMore === false`), even on an empty page. */
  atHistoryStart?: boolean;
  /** Server-issued transcript cursor. Null only on the legacy chat.history path. */
  cursor: TranscriptCursor | null;
  /** Server-reported session run status (e.g. "running", "done", null). */
  status: string | null;
  /** Run ID of the currently active run, if any. */
  activeRunId: string | null;
  /** Server observed same-session work queued or active even without a run id. */
  queuedRunPending: boolean;
  /** Session-level model override (provider/model) set via /model directive, if any. */
  modelOverride: string | null;
  /** Who pinned it when it was not the operator: an agent, or Auto. */
  modelInitiatedBy: ModelInitiatedBy | null;
  /** What chose the pinned model, from the session's own record (lib/modelChosenBy.ts); null when it follows routing. */
  modelChosenBy: ModelChosenBy | null;
  /** EFFECTIVE session thinking level (override or resolved default); null on old runtimes. */
  thinkingLevel: string | null;
  /** Whether thinkingLevel came from an explicit session override. */
  thinkingLevelIsOverride: boolean | null;
  /** Which tier of the thinking ladder answered ("session", "entry", a default tier); null on old runtimes. */
  thinkingLevelSource: string | null;
  /** The session's route: each chain entry's own level keyed by provider/model; null when none. */
  routeThinking: Record<string, string> | null;
  /** Session fast-mode override, if set. */
  fastMode: boolean | null;
  /** Until when a reply from another instance is still expected; null when none is. */
  a2aRepliesAllowedUntil: number | null;
  /** Transient fallback notice ("selected X, running on Y"); null when none. */
  modelFallback: SessionModelFallback | null;
  routeDecision?: RouteDecisionInfo | null;
  temporaryFallback?: TemporaryFallbackNotice | null;
  repinNotice?: RepinNotice | null;
  /** How the chat's own accounts bill, per provider; empty when the read carried none. */
  accountBilling: SessionAccountBilling[];
  /** Server-side marker that the current turn is between tools_load and its automatic follow-up. */
  autoContinuationPending: AutoContinuationPendingInfo | null;
  /** Runtime-owned summary of the current user-visible session state. */
  sessionActivity: SessionActivityInfo | null;
  /** Authoritative server composer queue snapshot returned with atomic open. */
  composerQueue?: QueueSnapshot | null;
  /** The read carried no settings: its activity snapshot was missing (the
   *  activity read failed, or the open's snapshot threw) or the read itself
   *  failed. Its null pin, effort and fast mode mean "not known", not "none",
   *  so the caller keeps the ones it has; applied, they cleared the pin and
   *  the picker showed the routed default while the pin held (T-32f9b1376129). */
  settingsUnknown?: true;
  /** Whether the chat's stored settings are damaged; null when they are not, left out when the read can't say. */
  damagedChat?: DamagedChat | null;
}

interface TranscriptCursor {
  sessionId: string;
  /** Opaque append-lineage token. A change means the transcript was rewritten. */
  lineage: string | null;
  /** Opaque equality token for the exact transcript state. */
  rev: string | null;
  /** Highest raw transcript seq, including rows suppressed by the UI mapper. */
  latestSeq: number;
  totalCount: number;
}

interface HistoryPagePayload {
  sessionId?: unknown;
  messages?: unknown;
  hasMore?: unknown;
  totalCount?: unknown;
  latestSeq?: unknown;
  rev?: unknown;
  lineage?: unknown;
  throughSeq?: unknown;
  resetRequired?: unknown;
  resetReason?: unknown;
  playerOneSessionVersion?: unknown;
  resolvedEntryId?: unknown;
  resolution?: unknown;
}

type TranscriptDeltaResult =
  | { mode: "noop"; cursor: TranscriptCursor }
  | { mode: "append"; cursor: TranscriptCursor; messages: RawChatMessage[] }
  | { mode: "reset"; reason: string }
  | { mode: "session_not_found" }
  | { mode: "unsupported" };

/** Terminal error raised when `chat.history.page` (or `sessions.messages.open`)
 *  reports that the session does not exist. Distinct from transient network,
 *  timeout, or `transcript_not_found` failures so polling stops after the first
 *  response instead of retrying for hours. */
class HistorySessionNotFoundError extends Error {
  readonly sessionKey: string;
  constructor(sessionKey: string) {
    super(`No session for ${sessionKey}`);
    this.name = "HistorySessionNotFoundError";
    this.sessionKey = sessionKey;
  }
}

/** True when a gateway response reports a terminal missing/deleted session
 *  rather than a transient transport, timeout, or unwritten-transcript error. */
export function isSessionNotFoundResponse(res: Pick<ResponseFrame, "ok" | "error">): boolean {
  if (res.ok || !res.error) return false;
  const reason = res.error.details?.reason;
  const detailCode = res.error.details?.code;
  if (
    reason === "session_not_found" ||
    detailCode === "session_not_found" ||
    res.error.code === "session_not_found"
  ) {
    return true;
  }
  // Compatibility fallback for runtimes or fixtures that omit `details.reason`
  // on `INVALID_REQUEST: No session for <key>`. Never treat retryable errors
  // as terminal.
  if (
    res.error.retryable !== true &&
    res.error.code === "INVALID_REQUEST" &&
    typeof res.error.message === "string" &&
    /^no session for\b/i.test(res.error.message.trim())
  ) {
    return true;
  }
  return false;
}

type TranscriptSyncMode = "delta" | "reset";
type HistoryFetcher = () => Promise<FetchHistoryResult>;

interface PendingTranscriptSync {
  epoch: number;
  sessionKey: string;
  mode: TranscriptSyncMode;
  reasons: Set<string>;
  historyFetcher?: HistoryFetcher;
}

interface TranscriptSyncFlight {
  epoch: number;
  sessionKey: string;
  promise: Promise<RawChatMessage[] | null>;
}

interface OlderPageFlight {
  epoch: number;
  sessionKey: string;
  id: number;
}

interface EntryWindowFlight {
  epoch: number;
  sessionKey: string;
  promise: Promise<EntryWindowResult>;
}

interface AutoContinuationPendingInfo {
  kind: string;
  scheduledAt?: number;
  expiresAt?: number;
}

type SessionActivityState =
  | "running"
  | "queued"
  | "tool_continuation"
  | "waiting_for_user"
  | "waiting_for_reset"
  | "failed"
  | "stopped"
  | "idle";

interface SessionActivityInfo {
  /** A compaction is running server-side right now (see runtime
   *  session-activity). Lets a page opened MID-compaction adopt the state:
   *  the live `compaction` stream only reaches clients that were already
   *  connected when it began. */
  compacting: boolean;
  /** The episode that compaction is, when the runtime says: the `operationId` its entries carry, so the tab draws the
   *  card the entries will draw and not a second one beside them. */
  compactionEpisodeId?: string;
  state: SessionActivityState;
  active: boolean;
  awaitingUser: boolean;
  source?: string;
  activeRunId?: string;
  queuedRunPending?: boolean;
  autoContinuationPending?: AutoContinuationPendingInfo | null;
  status?: string | null;
  /** The turn has made no progress for the runtime's stuck threshold (#778). */
  stuck: ReplyStuck;
  /** Present when the session is parked waiting for a cooled account to reset. */
  cooldownWait?: CooldownWaitInfo | null;
}

interface AutoContinuationPendingState extends AutoContinuationPendingInfo {
  source: "history" | "tool-result";
  sourceRunId?: string;
  expiresAt: number;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeEntryWindowResolution(value: unknown): EntryWindowResult | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const resolution = value as Record<string, unknown>;
  if (resolution.state === "summarised") {
    const rawCompaction = resolution.compaction;
    if (!rawCompaction || typeof rawCompaction !== "object" || Array.isArray(rawCompaction)) {
      return { state: "unindexed", reason: "invalid_resolution" };
    }
    const compaction = rawCompaction as Record<string, unknown>;
    const operationId = typeof compaction.operationId === "string"
      ? compaction.operationId.trim()
      : "";
    const compactionEntryId = typeof compaction.compactionEntryId === "string"
      ? compaction.compactionEntryId.trim()
      : "";
    return operationId && compactionEntryId
      ? { state: "summarised", compaction: { operationId, compactionEntryId } }
      : { state: "unindexed", reason: "invalid_resolution" };
  }
  if (resolution.state === "gone" || resolution.state === "unindexed") {
    const reason = typeof resolution.reason === "string" && resolution.reason.trim()
      ? resolution.reason.trim()
      : undefined;
    return {
      state: resolution.state,
      ...(reason ? { reason } : {}),
    };
  }
  return { state: "unindexed", reason: "invalid_resolution" };
}

/** Resolve the exact current entry returned for an around-entry request. Alias
 * chasing can replace the requested id, so the runtime's resolved id is the
 * authority. A supplied timestamp must still match the returned locator. */
function resolvedEntryWindowTarget(
  payload: HistoryPagePayload,
  messages: readonly RawChatMessage[],
  requested: EntryWindowTarget,
): EntryWindowTarget | null {
  const hasResolvedEntryId = Object.prototype.hasOwnProperty.call(payload, "resolvedEntryId");
  if (hasResolvedEntryId && typeof payload.resolvedEntryId !== "string") return null;
  const resolvedEntryId = hasResolvedEntryId
    ? (payload.resolvedEntryId as string).trim()
    : requested.entryId;
  if (!resolvedEntryId) return null;

  for (const message of messages) {
    const locator = message.entryLocators?.find((candidate) =>
      candidate.entryId === resolvedEntryId &&
      (requested.entryTs === undefined || candidate.entryTs === requested.entryTs)
    );
    if (!locator) continue;
    return {
      entryId: locator.entryId,
      ...(locator.entryTs === undefined ? {} : { entryTs: locator.entryTs }),
    };
  }
  return null;
}

function normalizeAutoContinuationPending(raw: unknown): AutoContinuationPendingInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const kind = typeof data.kind === "string" && data.kind.trim() ? data.kind.trim() : "";
  if (!kind) return null;
  const scheduledAt = finiteNumber(data.scheduledAt);
  const expiresAt = finiteNumber(data.expiresAt);
  if (expiresAt !== undefined && Date.now() > expiresAt) return null;
  return {
    kind,
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

const SESSION_ACTIVITY_STATES = new Set<SessionActivityState>([
  "running",
  "queued",
  "tool_continuation",
  "waiting_for_user",
  "waiting_for_reset",
  "failed",
  "stopped",
  "idle",
]);

function normalizeCooldownWait(raw: unknown): CooldownWaitInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  const until = typeof data.until === "string" && data.until.trim() ? data.until.trim() : null;
  if (!until) return null;
  const account = typeof data.account === "string" && data.account.trim() ? data.account.trim() : undefined;
  const queuedCount =
    typeof data.queuedCount === "number" && Number.isFinite(data.queuedCount) && data.queuedCount >= 0
      ? Math.floor(data.queuedCount)
      : 0;
  return {
    until,
    ...(account ? { account } : {}),
    queuedCount,
    ...(data.outage === true ? { outage: true as const } : {}),
  };
}

function normalizeSessionActivity(raw: unknown): SessionActivityInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Record<string, unknown>;
  const state =
    typeof data.state === "string" && SESSION_ACTIVITY_STATES.has(data.state as SessionActivityState)
      ? data.state as SessionActivityState
      : null;
  if (!state) return null;
  const active =
    typeof data.active === "boolean"
      ? data.active
      : state === "running" || state === "queued" || state === "tool_continuation";
  const autoContinuationPending = normalizeAutoContinuationPending(data.autoContinuationPending);
  const cooldownWait = normalizeCooldownWait(data.cooldownWait);
  return {
    state,
    active,
    compacting: data.compacting === true,
    compactionEpisodeId: readCompactingActivity(data).episodeId ?? undefined,
    awaitingUser: data.awaitingUser === true || state === "waiting_for_user",
    source: typeof data.source === "string" ? data.source : undefined,
    activeRunId: typeof data.activeRunId === "string" ? data.activeRunId : undefined,
    queuedRunPending: data.queuedRunPending === true || state === "queued",
    autoContinuationPending,
    status: typeof data.status === "string" ? data.status : null,
    stuck: readReplyStuck(data.stuck),
    ...(cooldownWait ? { cooldownWait } : {}),
  };
}

/**
 * Whether a run is the `/compact` this tab sent, which makes no working state (no running turn, no empty reply). Any run
 * is taken for it while the send's answer is on its way, since the run is not known yet and the answer is a moment; after
 * that, only the run the answer named is, so a message sent next is a reply to wait for like any other. A reading that
 * names no run cannot be told apart, and is taken for the compaction's while its send has not settled.
 */
function isOwnCompactRun(
  answerPending: boolean,
  compactRunId: string | null,
  runId: string | null | undefined,
): boolean {
  return answerPending || (compactRunId !== null && (!runId || runId === compactRunId));
}

/** A reply placeholder that nothing has been streamed into: no text, no tool call, no reasoning. */
function isEmptyReplyPlaceholder(message: RawChatMessage): boolean {
  return message.role === "assistant" && Array.isArray(message.content) && message.content.length === 0;
}

function resultObject(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === "object") return value as Record<string, unknown>;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function isToolsLoadAutoContinuationScheduled(value: unknown): boolean {
  const obj = resultObject(value);
  const autoBump = obj?.autoBump;
  return Boolean(
    autoBump &&
    typeof autoBump === "object" &&
    (autoBump as { scheduled?: unknown }).scheduled === true,
  );
}

const TOOLS_LOADED_CONTINUATION_MARKER = "[[oc:tools-loaded]]";

function messageText(msg: RawChatMessage): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("\n");
}

function chatTraceMessage(message: RawChatMessage) {
  const createdAt = message.createdAt instanceof Date && !Number.isNaN(message.createdAt.getTime())
    ? message.createdAt.toISOString()
    : undefined;
  return {
    role: message.role,
    messageId: message.messageId,
    clientId: message.clientId,
    transcriptSeqs: message.transcriptSeqs,
    coveredSeqs: message.coveredSeqs,
    createdAt,
    timestamp: message.timestamp,
  };
}

function chatTraceOrder(messages: RawChatMessage[]) {
  return messages.slice(-30).map((message, index) => ({
    index: Math.max(0, messages.length - 30) + index,
    ...chatTraceMessage(message),
  }));
}

function isToolsLoadedContinuationMessage(msg: RawChatMessage): boolean {
  return msg.role === "user" && messageText(msg).includes(TOOLS_LOADED_CONTINUATION_MARKER);
}

function findLastToolsLoadedContinuationIndex(messages: RawChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isToolsLoadedContinuationMessage(messages[i])) return i;
  }
  return -1;
}

function historyShowsAutoContinuationProgress(messages: RawChatMessage[]): boolean {
  const markerIndex = findLastToolsLoadedContinuationIndex(messages);
  if (markerIndex < 0) return false;

  for (let i = markerIndex + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant" || msg.role === "toolResult") return true;
  }
  return false;
}

function historyEndsWithAssistantText(messages: RawChatMessage[]): boolean {
  const last = messages.at(-1);
  return Boolean(last && last.role === "assistant" && messageText(last).trim());
}

function isScheduledToolsLoadResult(msg: RawChatMessage): boolean {
  return (
    msg.role === "toolResult" &&
    msg.toolName === "tools_load" &&
    !msg.isError &&
    isToolsLoadAutoContinuationScheduled(messageText(msg))
  );
}

function pendingInfoFromMessage(msg: RawChatMessage): AutoContinuationPendingInfo | null {
  const scheduledAt = msg.createdAt?.getTime();
  const baseTime = finiteNumber(scheduledAt) ?? Date.now();
  const expiresAt = baseTime + AUTO_CONTINUATION_PENDING_TIMEOUT_MS;
  if (Date.now() > expiresAt) return null;
  return { kind: "tools_load", scheduledAt: baseTime, expiresAt };
}

function deriveAutoContinuationPendingFromHistory(messages: RawChatMessage[]): AutoContinuationPendingInfo | null {
  const markerIndex = findLastToolsLoadedContinuationIndex(messages);
  if (markerIndex >= 0) {
    if (historyShowsAutoContinuationProgress(messages)) return null;
    return pendingInfoFromMessage(messages[markerIndex]);
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isScheduledToolsLoadResult(msg)) {
      return pendingInfoFromMessage(msg);
    }
    if (msg.role === "assistant" || msg.role === "toolResult") return null;
  }
  return null;
}

function hasToolsLoadContinuationCandidate(tools: ActiveTool[]): boolean {
  return tools.some((tool) => tool.toolName === "tools_load" && !tool.isError);
}

function transcriptCursorFromPage(payload: HistoryPagePayload): TranscriptCursor | null {
  const sessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
  const latestSeq = typeof payload.latestSeq === "number" && Number.isFinite(payload.latestSeq)
    ? Math.max(0, Math.floor(payload.latestSeq))
    : null;
  const totalCount = typeof payload.totalCount === "number" && Number.isFinite(payload.totalCount)
    ? Math.max(0, Math.floor(payload.totalCount))
    : null;
  if (!sessionId || latestSeq == null || totalCount == null) return null;
  return {
    sessionId,
    lineage: typeof payload.lineage === "string" && payload.lineage ? payload.lineage : null,
    rev: typeof payload.rev === "string" ? payload.rev : null,
    latestSeq,
    totalCount,
  };
}

function cursorsShareHistory(
  left: TranscriptCursor,
  right: TranscriptCursor,
): boolean {
  if (left.sessionId !== right.sessionId) return false;
  if (left.lineage !== null || right.lineage !== null) {
    return left.lineage !== null && left.lineage === right.lineage;
  }
  // Legacy pagers have no lineage proof. Their exact revision is the only safe
  // boundary for an older-page request that raced a transcript change.
  return left.rev !== null && left.rev === right.rev;
}

function gatewayAdvertisesHistoryPager(gw: GatewayClient): boolean {
  return gw.features?.methods.includes("chat.history.page") === true;
}

/** Read only rows added after the server-issued raw seq cursor. The lineage
 * token makes the server, rather than the browser, decide whether a delta is
 * safe after a rewrite. Older pagers without lineage keep a conservative
 * compatibility path and request a reset whenever the metadata is ambiguous. */
async function fetchTranscriptDelta(
  gw: GatewayClient,
  sessionKey: string,
  cursor: TranscriptCursor,
): Promise<TranscriptDeltaResult> {
  const params: Record<string, unknown> = {
    sessionKey,
    after: cursor.latestSeq,
    limit: HISTORY_FETCH_LIMIT,
    afterSessionId: cursor.sessionId,
  };
  if (cursor.lineage) params.afterLineage = cursor.lineage;

  const res = await gw.request("chat.history.page", params);
  if (!res.ok) {
    if (isSessionNotFoundResponse(res)) return { mode: "session_not_found" };
    return { mode: "unsupported" };
  }
  if (!res.payload) return { mode: "unsupported" };
  const payload = res.payload as HistoryPagePayload;
  const nextCursor = transcriptCursorFromPage(payload);
  if (!nextCursor) return { mode: "unsupported" };

  if (payload.resetRequired === true) {
    return {
      mode: "reset",
      reason: typeof payload.resetReason === "string" ? payload.resetReason : "server-reset",
    };
  }
  if (nextCursor.sessionId !== cursor.sessionId) {
    return { mode: "reset", reason: "session-changed" };
  }
  if (cursor.lineage && nextCursor.lineage !== cursor.lineage) {
    return { mode: "reset", reason: "history-rewritten" };
  }
  if (!cursor.lineage && nextCursor.rev !== cursor.rev) {
    // A legacy cursor has no append-lineage proof. A changed revision may be a
    // clean append, a rewrite plus growth, or a rolling upgrade that has just
    // started issuing lineage tokens. Replace the bounded window rather than
    // merging rows across an unproved boundary.
    return { mode: "reset", reason: "legacy-ambiguous-change" };
  }
  if (nextCursor.latestSeq < cursor.latestSeq || nextCursor.totalCount < cursor.totalCount) {
    return { mode: "reset", reason: "cursor-ahead" };
  }
  if (nextCursor.rev && cursor.rev && nextCursor.rev === cursor.rev) {
    return { mode: "noop", cursor: nextCursor };
  }

  const hasMore = payload.hasMore === true;
  const throughSeq = typeof payload.throughSeq === "number" && Number.isFinite(payload.throughSeq)
    ? Math.max(0, Math.floor(payload.throughSeq))
    : hasMore
      ? null
      : nextCursor.latestSeq;
  if (hasMore || throughSeq == null || throughSeq < nextCursor.latestSeq) {
    // Never jump a raw cursor over a truncated or suppressed page. A bounded
    // recent-window reset is cheaper and safer than guessing from visible rows.
    return { mode: "reset", reason: "delta-too-large" };
  }

  const raw = Array.isArray(payload.messages)
    ? payload.messages.filter(
        (message): message is Record<string, unknown> =>
          Boolean(message) && typeof message === "object" && !Array.isArray(message),
      )
    : [];

  return {
    mode: "append",
    cursor: nextCursor,
    messages: mapRawChatMessages(raw),
  };
}

/** A read that brought no messages and no settings: its nulls mean "not known", not "none". */
function emptyHistoryResult(
  known: Pick<FetchHistoryResult, "sessionPending" | "damagedChat" | "composerQueue"> = {},
): FetchHistoryResult {
  return {
    messages: [],
    settingsUnknown: true,
    cursor: null,
    status: null,
    activeRunId: null,
    queuedRunPending: false,
    modelOverride: null,
    modelInitiatedBy: null,
    modelChosenBy: null,
    thinkingLevel: null,
    thinkingLevelIsOverride: null,
    thinkingLevelSource: null,
    routeThinking: null,
    fastMode: null,
    a2aRepliesAllowedUntil: null,
    modelFallback: null,
    accountBilling: NO_ACCOUNT_BILLING,
    autoContinuationPending: null,
    sessionActivity: null,
    ...known,
  };
}

/**
 * Load the recent history window + run-state for a session. Messages come from
 * the byte-offset paged path (chat.history.page, O(page)); run-state and the
 * model override come from the cheap chat.activity snapshot. Falls back to
 * chat.history when the paged RPC is unavailable on an older runtime.
 */
async function fetchHistory(
  gw: GatewayClient,
  sessionKey: string,
): Promise<FetchHistoryResult> {
  const t0 = Date.now();
  const [pageRes, actRes] = await Promise.all([
    gw.request("chat.history.page", { sessionKey, limit: HISTORY_FETCH_LIMIT }),
    gw.request("chat.activity", { sessionKey }),
  ]);
  const roundTripMs = Date.now() - t0;

  // Only a runtime that does not advertise the pager may need the legacy
  // compatibility read. A failed advertised page is transient; falling back
  // here would turn every quiet cursor heartbeat into a full-history request.
  if (!pageRes.ok || !pageRes.payload) {
    if (isSessionNotFoundResponse(pageRes)) {
      // A damaged chat has no readable record, so its history reads as "no session". It is there all the same.
      const damagedChat = actRes.ok ? readDamagedChat(actRes.payload) : null;
      if (damagedChat) return emptyHistoryResult({ damagedChat });
      throw new HistorySessionNotFoundError(sessionKey);
    }
    if (gatewayAdvertisesHistoryPager(gw)) {
      throw new Error("Advertised chat.history.page request failed");
    }
    return fetchHistoryLegacy(gw, sessionKey);
  }

  const pagePayload = pageRes.payload as HistoryPagePayload;
  const result = historyResultFromPage(
    pagePayload,
    actRes.ok ? actRes.payload : null,
  );

  if (chatDebug.enabled) {
    let bytes = 0;
    try { bytes = JSON.stringify(pageRes.payload).length; } catch { /* ignore */ }
    chatDebug.log("perf", "chat.history.page:resp", {
      sessionKey,
      data: { roundTripMs, msgCount: result.messages.length, bytes },
    },
    `${roundTripMs}ms · ${result.messages.length} msgs · ${Math.round(bytes / 1024)}KB (paged open)`);
  }

  return result;
}

type ChatActivityPayload = {
  status?: string;
  activeRunId?: string;
  queuedRunPending?: boolean;
  providerOverride?: string;
  modelOverride?: string;
  modelInitiatedBy?: unknown;
  modelChosenBy?: unknown;
  thinkingLevel?: string;
  thinkingLevelIsOverride?: boolean;
  thinkingLevelSource?: string;
  routeThinking?: Record<string, string> | null;
  fastMode?: boolean;
  a2aRepliesAllowedUntil?: unknown;
  modelFallback?: unknown;
  routeDecision?: unknown;
  temporaryFallback?: unknown;
  repinNotice?: unknown;
  accountBilling?: unknown;
  autoContinuationPending?: unknown;
  sessionActivity?: unknown;
  activity?: unknown;
};

/** The chat's own model and effort settings as `chat.activity` reports them:
 *  the pin, the resolved effort with its provenance and the route's per-entry
 *  levels, fast mode, and the fallback notice. One reader for the full open
 *  and for the settings-only refresh, so the two cannot drift. */
export interface SessionSettingsSnapshot {
  modelOverride: string | null;
  /** Who pinned it when it was not the operator; null for the operator or no pin. */
  modelInitiatedBy: ModelInitiatedBy | null;
  /** What chose the pinned model, from the session's own record (lib/modelChosenBy.ts); null when it follows routing. */
  modelChosenBy: ModelChosenBy | null;
  thinkingLevel: string | null;
  thinkingLevelIsOverride: boolean | null;
  thinkingLevelSource: string | null;
  routeThinking: Record<string, string> | null;
  fastMode: boolean | null;
  modelFallback: SessionModelFallback | null;
  routeDecision: RouteDecisionInfo | null;
  temporaryFallback: TemporaryFallbackNotice | null;
  repinNotice: RepinNotice | null;
  accountBilling: SessionAccountBilling[];
  /** The stored settings are damaged; every other field is then null, since what the answer names is not the chat's own. */
  damagedChat: DamagedChat | null;
}

export function sessionSettingsFromActivity(payload: unknown): SessionSettingsSnapshot {
  const damagedChat = readDamagedChat(payload);
  const act = (
    !damagedChat && payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null
  ) as ChatActivityPayload | null;
  const prov = typeof act?.providerOverride === "string" ? act.providerOverride : null;
  const model = typeof act?.modelOverride === "string" ? act.modelOverride : null;
  return {
    modelOverride: prov && model ? `${prov}/${model}` : null,
    modelInitiatedBy: prov && model ? (readModelInitiatedBy(act?.modelInitiatedBy) ?? null) : null,
    modelChosenBy: readModelChosenBy(act?.modelChosenBy),
    thinkingLevel: typeof act?.thinkingLevel === "string" ? act.thinkingLevel : null,
    thinkingLevelIsOverride:
      typeof act?.thinkingLevelIsOverride === "boolean" ? act.thinkingLevelIsOverride : null,
    thinkingLevelSource: typeof act?.thinkingLevelSource === "string" ? act.thinkingLevelSource : null,
    routeThinking: normalizeRouteThinking(act?.routeThinking),
    fastMode: typeof act?.fastMode === "boolean" ? act.fastMode : null,
    modelFallback: normalizeModelFallback(act?.modelFallback),
    routeDecision: readRouteDecision(act?.routeDecision),
    temporaryFallback: readTemporaryFallback(act?.temporaryFallback),
    repinNotice: readRepinNotice(act?.repinNotice),
    accountBilling: normalizeAccountBilling(act?.accountBilling),
    damagedChat,
  };
}

/** The reply window off a session payload: a positive timestamp, or null. */
function readA2aRepliesAllowedUntil(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** The recent window (the open page, or a reset's page read back from the
 *  tail) and the activity snapshot as one history result. */
function historyResultFromPage(
  pagePayload: HistoryPagePayload,
  activityPayload: unknown,
): FetchHistoryResult {
  const raw = Array.isArray(pagePayload.messages)
    ? pagePayload.messages.filter(
        (message): message is Record<string, unknown> =>
          Boolean(message) && typeof message === "object" && !Array.isArray(message),
      )
    : [];
  const mapped = mapRawChatMessages(raw);
  // A recent window with hasMore false has nothing that renders below it: at
  // most the session-open markers the server suppresses (readSeqRange in the
  // runtime's chat-history-index.ts). Cover those seqs here, the way an empty
  // older page does, so the chat knows it holds the start of its history
  // without a load-older round trip that returns nothing.
  const floor = pagePayload.hasMore === false ? minTranscriptSeq(mapped) : null;
  const messages = floor != null ? coverSeqsBelow(mapped, floor) : mapped;
  const act = (
    activityPayload &&
    typeof activityPayload === "object" &&
    !Array.isArray(activityPayload)
      ? activityPayload
      : null
  ) as ChatActivityPayload | null;
  const status = typeof act?.status === "string" ? act.status : null;
  const activeRunId = typeof act?.activeRunId === "string" ? act.activeRunId : null;
  const queuedRunPending = act?.queuedRunPending === true;
  const {
    modelOverride,
    modelInitiatedBy,
    modelChosenBy,
    thinkingLevel,
    thinkingLevelIsOverride,
    thinkingLevelSource,
    routeThinking,
    fastMode,
    modelFallback,
    routeDecision,
    temporaryFallback,
    repinNotice,
    accountBilling,
    damagedChat,
  } = sessionSettingsFromActivity(act);
  const a2aRepliesAllowedUntil = readA2aRepliesAllowedUntil(act?.a2aRepliesAllowedUntil);
  const autoContinuationPending = normalizeAutoContinuationPending(act?.autoContinuationPending);
  const sessionActivity = normalizeSessionActivity(act?.sessionActivity ?? act?.activity);

  return {
    messages,
    atHistoryStart: pagePayload.hasMore === false,
    cursor: transcriptCursorFromPage(pagePayload),
    status,
    activeRunId,
    queuedRunPending,
    modelOverride,
    modelInitiatedBy,
    modelChosenBy,
    thinkingLevel,
    thinkingLevelIsOverride,
    thinkingLevelSource,
    routeThinking,
    fastMode,
    a2aRepliesAllowedUntil,
    modelFallback,
    routeDecision,
    temporaryFallback,
    repinNotice,
    accountBilling,
    autoContinuationPending,
    sessionActivity,
    ...(act ? { damagedChat } : { settingsUnknown: true as const }),
  };
}

/** The route's per-entry levels as chat.activity reports them, or null. */
function normalizeRouteThinking(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, level] of Object.entries(value as Record<string, unknown>)) {
    if (typeof level === "string" && level) out[key] = level;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function recordsMatchOpenWatermark(
  history: HistoryPagePayload,
  watermark: HistoryPagePayload,
): boolean {
  const historyCursor = transcriptCursorFromPage(history);
  const watermarkCursor = transcriptCursorFromPage(watermark);
  if (!historyCursor || !watermarkCursor) return false;
  if (
    historyCursor.sessionId !== watermarkCursor.sessionId ||
    historyCursor.lineage !== watermarkCursor.lineage ||
    historyCursor.rev !== watermarkCursor.rev ||
    historyCursor.latestSeq !== watermarkCursor.latestSeq ||
    historyCursor.totalCount !== watermarkCursor.totalCount
  ) {
    return false;
  }
  const historyThrough = finiteNumber(history.throughSeq);
  const watermarkThrough = finiteNumber(watermark.throughSeq);
  if (historyThrough === undefined || historyThrough !== watermarkThrough) return false;
  const historyVersion = finiteNumber(history.playerOneSessionVersion);
  const watermarkVersion = finiteNumber(watermark.playerOneSessionVersion);
  return historyVersion === watermarkVersion;
}

/**
 * Subscribes this connection to a chat's messages, for an item's window with the mark that it is not a reader. A
 * runtime from before the mark refuses the whole call for the unknown field: the window then subscribes without it and
 * counts as a reader, as the chat open in a second tab does.
 */
async function subscribeToMessages(gw: GatewayClient, key: string, itemWindow: boolean) {
  if (!itemWindow) return gw.request("sessions.messages.subscribe", { key });
  const marked = await gw.request("sessions.messages.subscribe", { key, itemWindow: true });
  const refusedMark = !marked.ok && marked.error?.code === "INVALID_REQUEST" && /unexpected property 'itemWindow'/.test(marked.error.message ?? "");
  return refusedMark ? gw.request("sessions.messages.subscribe", { key }) : marked;
}

async function fetchOpenedHistory(
  gw: GatewayClient,
  sessionKey: string,
  earlyOpen?: EarlyChatOpenClaim | null,
): Promise<FetchHistoryResult> {
  const t0 = Date.now();
  const response = await (
    earlyOpen?.response ??
    gw.request("sessions.messages.open", {
      key: sessionKey,
      limit: HISTORY_FETCH_LIMIT,
    })
  );
  const payload = response.payload as {
    subscribed?: unknown;
    sessionPending?: unknown;
    history?: unknown;
    activity?: unknown;
    watermark?: unknown;
    composerQueue?: unknown;
  } | undefined;
  const composerQueue = normalizeQueueSnapshot(payload?.composerQueue, sessionKey);
  if (response.ok && payload?.subscribed === true && payload.sessionPending === true) {
    // The session does not exist yet (a new chat whose first send has not run):
    // the runtime kept the subscription and shipped no history. Start empty;
    // durable rows arrive as session.message pushes once the session is
    // created, and the run-lifecycle cursor seed fetches the page that anchors
    // bounded delta repair.
    // A pinned chat whose transcript is briefly unreadable while work runs
    // opens this way too, so its null settings are not known to be none. A
    // damaged chat does as well, and the answer says so.
    return emptyHistoryResult({
      sessionPending: true,
      damagedChat: readDamagedChat(payload),
      composerQueue: composerQueue ?? emptyQueueSnapshot(sessionKey),
    });
  }
  if (!response.ok && isSessionNotFoundResponse(response)) {
    throw new HistorySessionNotFoundError(sessionKey);
  }
  const history = payload?.history;
  const watermark = payload?.watermark;
  const activity = payload?.activity;
  if (
    !response.ok ||
    payload?.subscribed !== true ||
    !history ||
    typeof history !== "object" ||
    Array.isArray(history) ||
    !watermark ||
    typeof watermark !== "object" ||
    Array.isArray(watermark) ||
    !(
      activity === null ||
      (activity !== undefined && typeof activity === "object" && !Array.isArray(activity))
    ) ||
    !recordsMatchOpenWatermark(
      history as HistoryPagePayload,
      watermark as HistoryPagePayload,
    )
  ) {
    throw new Error("sessions.messages.open returned an invalid snapshot");
  }

  const result = {
    ...historyResultFromPage(history as HistoryPagePayload, activity),
    composerQueue,
  };
  if (chatDebug.enabled) {
    const roundTripMs = earlyOpen?.requestRoundTripMs() ?? Date.now() - t0;
    let bytes = 0;
    try { bytes = JSON.stringify(response.payload).length; } catch { /* ignore */ }
    chatDebug.log("perf", "sessions.messages.open:resp", {
      sessionKey,
      data: { roundTripMs, msgCount: result.messages.length, bytes },
    },
    `${roundTripMs}ms · ${result.messages.length} msgs · ${Math.round(bytes / 1024)}KB (atomic open)`);
  }
  return result;
}

/**
 * Legacy history loader (chat.history). Fallback for runtimes without the
 * paged chat.history.page RPC. Older runtimes may read the whole transcript
 * regardless of `limit`, so this remains the compatibility slow path.
 */
async function fetchHistoryLegacy(
  gw: GatewayClient,
  sessionKey: string,
): Promise<FetchHistoryResult> {
  const t0 = Date.now();
  const res = await gw.request("chat.history", { sessionKey, limit: HISTORY_FETCH_LIMIT });
  const roundTripMs = Date.now() - t0;
  if (!res.ok || !res.payload) {
    chatDebug.log("perf", "chat.history:fail", { sessionKey, data: { roundTripMs } },
      `${roundTripMs}ms · request failed`);
    return emptyHistoryResult();
  }
  const payload = res.payload as {
    messages?: Record<string, unknown>[];
    status?: string;
    activeRunId?: string;
    queuedRunPending?: boolean;
    providerOverride?: string;
    modelOverride?: string;
    modelInitiatedBy?: unknown;
    modelChosenBy?: unknown;
    thinkingLevel?: string;
    thinkingLevelIsOverride?: boolean;
    thinkingLevelSource?: string;
    routeThinking?: Record<string, string> | null;
    fastMode?: boolean;
    autoContinuationPending?: unknown;
    sessionActivity?: unknown;
    activity?: unknown;
  };
  const raw = payload.messages ?? [];
  // Phase 0 load-time instrumentation: server round-trip + payload size. The
  // runtime reads the whole transcript regardless of `limit`, so a large
  // roundTripMs here points at the runtime read, not the UI.
  if (chatDebug.enabled) {
    let bytes = 0;
    try { bytes = JSON.stringify(res.payload).length; } catch { /* ignore */ }
    chatDebug.log("perf", "chat.history:resp", { sessionKey, data: { roundTripMs, msgCount: raw.length, bytes } },
      `${roundTripMs}ms · ${raw.length} msgs · ${Math.round(bytes / 1024)}KB`);
  }
  const status = typeof payload.status === "string" ? payload.status : null;
  const activeRunId = typeof payload.activeRunId === "string" ? payload.activeRunId : null;
  const queuedRunPending = payload.queuedRunPending === true;
  const prov = typeof payload.providerOverride === "string" ? payload.providerOverride : null;
  const model = typeof payload.modelOverride === "string" ? payload.modelOverride : null;
  const modelOverride = prov && model ? `${prov}/${model}` : null;
  const modelInitiatedBy = modelOverride ? (readModelInitiatedBy(payload.modelInitiatedBy) ?? null) : null;
  const modelChosenBy = readModelChosenBy(payload.modelChosenBy);
  const thinkingLevel = typeof payload.thinkingLevel === "string" ? payload.thinkingLevel : null;
  const thinkingLevelIsOverride =
    typeof payload.thinkingLevelIsOverride === "boolean"
      ? payload.thinkingLevelIsOverride
      : null;
  const thinkingLevelSource =
    typeof payload.thinkingLevelSource === "string" ? payload.thinkingLevelSource : null;
  const routeThinking = normalizeRouteThinking(payload.routeThinking);
  const fastMode = typeof payload.fastMode === "boolean" ? payload.fastMode : null;
  const autoContinuationPending = normalizeAutoContinuationPending(payload.autoContinuationPending);
  const sessionActivity = normalizeSessionActivity(payload.sessionActivity ?? payload.activity);

  const messages = mapRawChatMessages(raw);
  return {
    messages,
    cursor: null,
    status,
    activeRunId,
    queuedRunPending,
    modelOverride,
    modelInitiatedBy,
    modelChosenBy,
    thinkingLevel,
    thinkingLevelIsOverride,
    thinkingLevelSource,
    routeThinking,
    fastMode,
    a2aRepliesAllowedUntil: readA2aRepliesAllowedUntil(
      (payload as { a2aRepliesAllowedUntil?: unknown }).a2aRepliesAllowedUntil,
    ),
    // Legacy chat.history predates the fallback notice field.
    modelFallback: null,
    accountBilling: NO_ACCOUNT_BILLING,
    autoContinuationPending,
    sessionActivity,
  };
}

async function fetchSessionActivity(
  gw: GatewayClient,
  sessionKey: string,
  /** Filled with the read's `accountBilling` when it carries one, so a turn's end refreshes the chip's note. */
  out?: { accountBilling?: SessionAccountBilling[] },
): Promise<SessionActivityInfo | null> {
  const t0 = Date.now();
  const res = await gw.request("chat.activity", { sessionKey });
  const roundTripMs = Date.now() - t0;
  if (!res.ok || !res.payload) {
    chatDebug.log("perf", "chat.activity:fail", { sessionKey, data: { roundTripMs } },
      `${roundTripMs}ms · request failed`);
    return null;
  }
  const payload = res.payload as {
    sessionActivity?: unknown;
    activity?: unknown;
    accountBilling?: unknown;
  };
  if (out && "accountBilling" in payload) out.accountBilling = normalizeAccountBilling(payload.accountBilling);
  const activity = normalizeSessionActivity(payload.sessionActivity ?? payload.activity ?? payload);
  chatDebug.log("perf", "chat.activity:resp", {
    sessionKey,
    data: { roundTripMs, state: activity?.state, active: activity?.active },
  }, `${roundTripMs}ms · ${activity?.state ?? "unknown"}`);
  return activity;
}

/** Stamps a cleared run: when, and which run in which chat when known (T-614c41700827). */
function noteRunCleared(
  clearedAtRef: { current: number },
  clearedRunRef: { current: ClearedRun | null },
  sessionKey: string | null,
  runId: string | null | undefined,
): void {
  const at = Date.now();
  clearedAtRef.current = at;
  clearedRunRef.current = { sessionKey, runId: runId || null, at };
}

function isAuthoritativeInactiveActivity(activity: SessionActivityInfo): boolean {
  return !activity.active && (
    activity.state === "waiting_for_user" ||
    activity.state === "waiting_for_reset" ||
    activity.state === "failed" ||
    activity.state === "stopped" ||
    activity.state === "idle"
  );
}

/** Smallest transcript seq across the given messages, or null if none carry one. */
function minTranscriptSeq(msgs: RawChatMessage[]): number | null {
  let min: number | null = null;
  for (const m of msgs) {
    // Include coveredSeqs: seqs of hidden/skipped messages (e.g. the hidden
    // kickoff at seq 1) folded onto a rendered entry, so the load-older floor
    // reflects the true oldest transcript seq, not just the visible ones.
    for (const s of m.transcriptSeqs ?? []) if (min == null || s < min) min = s;
    for (const s of m.coveredSeqs ?? []) if (min == null || s < min) min = s;
  }
  return min;
}

/** Covers every transcript seq below `floor` on the first message, once the
 *  server has said nothing that renders lies below it (the session-open
 *  markers and other suppressed rows). minTranscriptSeq then reaches 1, so
 *  hasMoreOlder goes false and nothing asks for an older page that could only
 *  come back empty. */
function coverSeqsBelow(messages: RawChatMessage[], floor: number): RawChatMessage[] {
  if (messages.length === 0 || floor <= 1) return messages;
  const [first, ...rest] = messages;
  const below = Array.from({ length: floor - 1 }, (_, i) => i + 1);
  return [{ ...first, coveredSeqs: [...(first.coveredSeqs ?? []), ...below] }, ...rest];
}

function tailEvictedOldest(prev: RawChatMessage[], next: RawChatMessage[]): boolean {
  const a = prev[0], b = next[0];
  const aSeq = a ? maxTranscriptSeq(a) : null;
  const bSeq = b ? maxTranscriptSeq(b) : null;
  return Boolean(a && b && !sameTranscriptMessage(a, b) && aSeq != null && bSeq != null && bSeq > aSeq);
}

/** Combine on-demand older pages with the polled set, dropping any older entry
 *  whose messageId already appears in the polled set (defensive de-dup at the
 *  seam). Older pages are strictly older, so in practice there is no overlap. */
function combineOlderServer(older: RawChatMessage[], server: RawChatMessage[]): RawChatMessage[] {
  if (older.length === 0) return server;
  const serverIds = new Set(server.map((m) => m.messageId).filter(Boolean));
  const filtered = older.filter((m) => !m.messageId || !serverIds.has(m.messageId));
  return filtered.length > 0 ? [...filtered, ...server] : server;
}

/** Add a centred navigation window to the ordinary older+tail render path.
 * Canonical tail rows win on overlap. New rows are inserted by transcript seq
 * without changing either pager collection or its cursor. */
function combineHistoryWindows(
  older: RawChatMessage[],
  navigation: RawChatMessage[],
  server: RawChatMessage[],
): RawChatMessage[] {
  const combined = combineOlderServer(older, server);
  if (navigation.length === 0) return combined;
  const result = [...combined];
  for (const candidate of navigation) {
    if (result.some((message) => sameTranscriptMessage(message, candidate))) continue;
    const seq = minTranscriptSeq([candidate]);
    if (seq === null) {
      result.push(candidate);
      continue;
    }
    const insertion = result.findIndex((message) => {
      const messageSeq = minTranscriptSeq([message]);
      return messageSeq === null || messageSeq > seq;
    });
    if (insertion === -1) result.push(candidate);
    else result.splice(insertion, 0, candidate);
  }
  return result;
}

function sameTeamChatMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  const a = left.teamChat;
  const b = right.teamChat;
  if (!a || !b) return false;
  return (
    a.threadId === b.threadId &&
    a.direction === b.direction &&
    (a.runId ?? "") === (b.runId ?? "") &&
    a.fromSessionKey === b.fromSessionKey &&
    (a.toSessionKey ?? "") === (b.toSessionKey ?? "") &&
    messageText(left) === messageText(right)
  );
}

/** True when two team-chat rows share the exchange correlation tuple that
 *  stableMessageId keys team-chat rows on. A live preview and a durable row
 *  with the same tuple get the SAME assistant-ui id (by design, so the card
 *  doesn't remount as it settles) -- which means they must never coexist in
 *  the rendered array, even when their text drifted apart (client-side text
 *  transforms make exact-text matching unreliable). */
function collidingTeamChatId(left: RawChatMessage, right: RawChatMessage): boolean {
  const a = left.teamChat;
  const b = right.teamChat;
  // Rows without a runId don't use the tuple-based id, so they can't collide.
  if (!a?.runId || !b?.runId) return false;
  return (
    a.threadId === b.threadId &&
    a.runId === b.runId &&
    a.direction === b.direction &&
    a.fromSessionKey === b.fromSessionKey &&
    (a.toSessionKey ?? "") === (b.toSessionKey ?? "")
  );
}

function sameTranscriptMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  if (left.messageId && right.messageId && left.messageId === right.messageId) return true;
  const rightSeqs = new Set(right.transcriptSeqs ?? []);
  if ((left.transcriptSeqs ?? []).some((seq) => rightSeqs.has(seq))) return true;
  return (
    (left.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true ||
      right.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true) &&
    sameTeamChatMessage(left, right)
  );
}

/** sameTranscriptMessage plus the preview-vs-durable correlation-tuple
 *  fallback, so a text drift can't leave a preview and its durable row in the
 *  array with a colliding assistant-ui id. Kept out of sameTranscriptMessage
 *  itself so callers can prefer exact matches first (see
 *  upsertTeamChatMessages). */
function sameOrCollidingTranscriptMessage(left: RawChatMessage, right: RawChatMessage): boolean {
  if (sameTranscriptMessage(left, right)) return true;
  const leftIsPreview = left.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true;
  const rightIsPreview = right.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true;
  return leftIsPreview !== rightIsPreview && collidingTeamChatId(left, right);
}

function maxTranscriptSeq(message: RawChatMessage): number | null {
  let max: number | null = null;
  for (const seq of message.transcriptSeqs ?? []) {
    if (max == null || seq > max) max = seq;
  }
  for (const seq of message.coveredSeqs ?? []) {
    if (max == null || seq > max) max = seq;
  }
  return max;
}

function maxTranscriptSeqAcross(messages: RawChatMessage[]): number {
  let max = 0;
  for (const message of messages) {
    max = Math.max(max, maxTranscriptSeq(message) ?? 0);
  }
  return max;
}

/**
 * Whether the chat has taken a message from the person. One the server refused can stay in the transcript, with an error
 * entry that names it, and the chat still starts with the next one.
 */
function chatHasTakenAMessage(messages: readonly RawChatMessage[]): boolean {
  const failed = new Set(
    messages.flatMap(({ system }) => (typeof system?.data?.rawError === "string" ? [system.data.runId] : [])),
  );
  return messages.some(
    (message) =>
      !message.system &&
      (message.role === "assistant" ||
        (message.role === "user" && !(message.clientId !== undefined && failed.has(message.clientId)))),
  );
}

/** The client id of a browser send this row is the durable copy of, if any.
 *
 * The operator's row carries the send's client id, and so does every typed
 * system entry the runtime writes for the same turn: a new chat's Sidekick
 * line lands just before the operator's row, sometimes in a push of its own.
 * Taking that entry for the echo dropped the preview (and acknowledged the
 * send) before the operator's row existed, so the first bubble vanished for a
 * commit and mounted again (#837), and a turn that failed between the two rows
 * would have counted its lost message as delivered. Only the operator's own,
 * positively sequenced row counts. */
function durableEchoClientId(message: RawChatMessage): string | undefined {
  if (!message.clientId || message.system) return undefined;
  const seq = maxTranscriptSeq(message);
  return seq != null && seq > 0 ? message.clientId : undefined;
}

/** Add normal idle-send previews to the rendered timeline without making them
 * part of canonical transcript state. The send-time sequence boundary keeps a
 * preview ahead of later assistant rows. Only the send's own durable row (see
 * `durableEchoClientId`) can replace it. */
function mergeOptimisticTimelinePreviews(
  current: RawChatMessage[],
  optimisticSends: OptimisticIdleSend[],
): RawChatMessage[] {
  let next = current;
  for (const pending of optimisticSends) {
    if (!pending.preview) continue;

    const preview = pending.preview;
    const durableEchoExists = current.some((message) => durableEchoClientId(message) === pending.id);
    if (durableEchoExists) continue;

    if (next === current) next = [...current];
    const insertPreview = (at: number) => {
      const stopped = pending.previewBelowStopped;
      next.splice(stopped ? indexBelowStoppedReply(next, at, stopped) : at, 0, preview);
    };
    const predecessorIndex = pending.previewAfterMessageId
      ? next.findIndex((message) => message.messageId === pending.previewAfterMessageId)
      : -1;
    if (predecessorIndex >= 0) {
      insertPreview(predecessorIndex + 1);
      continue;
    }
    if (pending.previewStartsTimeline) {
      insertPreview(0);
      continue;
    }
    const previewAfterSeq = pending.previewAfterSeq;
    if (previewAfterSeq == null) {
      next.push(preview);
      continue;
    }
    const insertAt = next.findIndex((message) => {
      const seq = maxTranscriptSeq(message);
      return seq != null && seq > previewAfterSeq;
    });
    if (insertAt >= 0) insertPreview(insertAt);
    else next.push(preview);
  }
  return next;
}

/** Upsert canonical transcript rows by id/sequence. Incoming rows replace
 * equal ids as well: a structural reset may carry an in-place edit whose id
 * did not change. */
function upsertTranscriptMessages(
  current: RawChatMessage[],
  incoming: RawChatMessage[],
): RawChatMessage[] {
  if (incoming.length === 0) return current;
  let next = [...current];
  const traceDecisions: Array<Record<string, unknown>> | null =
    chatDebug.enabled && incoming.length <= 20 ? [] : null;
  for (const message of incoming) {
    let index = next.findIndex((candidate) => sameTranscriptMessage(candidate, message));
    if (index < 0) {
      index = next.findIndex((candidate) => sameOrCollidingTranscriptMessage(candidate, message));
    }
    if (index >= 0) {
      const existingIsDurable = !next[index].messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX);
      const incomingIsPreview = message.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX) === true;
      if (existingIsDurable && incomingIsPreview) {
        traceDecisions?.push({
          action: "keep-durable-over-preview",
          index,
          incoming: chatTraceMessage(message),
        });
        continue;
      }
      const previous = next[index];
      const previousSeq = maxTranscriptSeq(previous);
      const incomingSeq = maxTranscriptSeq(message);
      if (previousSeq != null && incomingSeq == null) {
        traceDecisions?.push({
          action: "keep-sequenced-over-unsequenced",
          index,
          previous: chatTraceMessage(previous),
          incoming: chatTraceMessage(message),
        });
        continue;
      }
      if (incomingSeq != null && incomingSeq !== previousSeq) {
        next.splice(index, 1);
        const insertAt = next.findIndex((candidate) => {
          const candidateSeq = maxTranscriptSeq(candidate);
          return candidateSeq == null || candidateSeq > incomingSeq;
        });
        const nextIndex = insertAt >= 0 ? insertAt : next.length;
        next.splice(nextIndex, 0, message);
        traceDecisions?.push({
          action: previousSeq == null
            ? "promote-and-reinsert-by-sequence"
            : "reinsert-after-sequence-change",
          index: nextIndex,
          previous: chatTraceMessage(previous),
          incoming: chatTraceMessage(message),
        });
        continue;
      }
      next[index] = message;
      traceDecisions?.push({
        action: "replace-in-place",
        index,
        previous: chatTraceMessage(previous),
        incoming: chatTraceMessage(message),
      });
      continue;
    }

    const seq = maxTranscriptSeq(message);
    if (seq == null) {
      next.push(message);
      traceDecisions?.push({
        action: "append-without-sequence",
        index: next.length - 1,
        incoming: chatTraceMessage(message),
      });
      continue;
    }
    const insertAt = next.findIndex((candidate) => {
      const candidateSeq = maxTranscriptSeq(candidate);
      return candidateSeq == null || candidateSeq > seq;
    });
    if (insertAt >= 0) {
      next.splice(insertAt, 0, message);
      traceDecisions?.push({
        action: "insert-by-sequence",
        index: insertAt,
        incoming: chatTraceMessage(message),
      });
    } else {
      next.push(message);
      traceDecisions?.push({
        action: "append-with-sequence",
        index: next.length - 1,
        incoming: chatTraceMessage(message),
      });
    }
  }

  const durableIndexes = next
    .map((message, index) => (maxTranscriptSeq(message) == null ? -1 : index))
    .filter((index) => index >= 0);
  const excess = durableIndexes.length - HISTORY_FETCH_LIMIT;
  if (excess > 0) {
    const remove = new Set(durableIndexes.slice(0, excess));
    next = next.filter((_, index) => !remove.has(index));
  }
  if (traceDecisions) {
    chatDebug.log(
      "state",
      "timeline:transcript-upsert",
      {
        data: {
          currentCount: current.length,
          incomingCount: incoming.length,
          decisions: traceDecisions,
          resultOrder: chatTraceOrder(next),
        },
      },
      `${incoming.length} row(s), ${current.length} -> ${next.length}`,
    );
  }
  return next;
}

function mergeTranscriptDelta(
  current: RawChatMessage[],
  incoming: RawChatMessage[],
): RawChatMessage[] {
  return upsertTranscriptMessages(current, incoming);
}

const EMPTY_USAGE_ACCOUNTING: AssistantUsageAccounting = {
  version: 1,
  epoch: 0,
  sinceCompaction: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function addUsageCount(left: number, right: number | undefined): number {
  const normalized =
    typeof right === "number" && Number.isFinite(right) && right > 0
      ? Math.floor(right)
      : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, left + normalized);
}

/** Replay only the already-loaded usage metadata. Paged history provides an
 * authoritative ledger checkpoint on every supported assistant row, so this
 * remains correct even when the browser has not loaded the start of a long
 * compaction segment. Live rows after that checkpoint are then added once. */
function usageAccountingAfterMessages(messages: RawChatMessage[]): AssistantUsageAccounting {
  let accounting = EMPTY_USAGE_ACCOUNTING;
  for (const message of messages) {
    if (message.compaction) {
      accounting = {
        version: 1,
        epoch: Math.min(Number.MAX_SAFE_INTEGER, accounting.epoch + 1),
        sinceCompaction: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      };
      continue;
    }
    if (message.role !== "assistant") continue;
    if (message.usageAccounting?.version === 1) {
      accounting = message.usageAccounting;
      continue;
    }
    if (!message.usage) continue;
    accounting = {
      version: 1,
      epoch: accounting.epoch,
      sinceCompaction: {
        input: addUsageCount(accounting.sinceCompaction.input, message.usage.input),
        output: addUsageCount(accounting.sinceCompaction.output, message.usage.output),
        cacheRead: addUsageCount(accounting.sinceCompaction.cacheRead, message.usage.cacheRead),
        cacheWrite: addUsageCount(accounting.sinceCompaction.cacheWrite, message.usage.cacheWrite),
      },
    };
  }
  return accounting;
}

/** Add the cumulative ledger to a persisted live push without another history
 * request. Exact id/seq replacement prevents a duplicate push being counted
 * twice; an out-of-order row derives from rows strictly before its sequence and
 * the normal cursor repair later supplies authoritative metadata to successors. */
export function attachLiveUsageAccounting(
  current: RawChatMessage[],
  incoming: RawChatMessage[],
  playerOneSessionVersion: unknown,
): RawChatMessage[] {
  if (playerOneSessionVersion !== 1) {
    return incoming.map((message) => {
      if (!message.usageAccounting) return message;
      const legacyMessage = { ...message };
      delete legacyMessage.usageAccounting;
      return legacyMessage;
    });
  }

  let working = current;
  const accounted: RawChatMessage[] = [];
  for (const message of incoming) {
    let next = message;
    if (message.role === "assistant" && message.usage && !message.usageAccounting) {
      const messageSeq = maxTranscriptSeq(message);
      const existingIndex = working.findIndex((candidate) =>
        sameTranscriptMessage(candidate, message),
      );
      const before = working.filter((candidate, index) => {
        if (sameTranscriptMessage(candidate, message)) return false;
        if (messageSeq === null) return existingIndex < 0 || index < existingIndex;
        const candidateSeq = maxTranscriptSeq(candidate);
        return candidateSeq !== null && candidateSeq < messageSeq;
      });
      const previous = usageAccountingAfterMessages(before);
      next = {
        ...message,
        usageAccounting: {
          version: 1,
          epoch: previous.epoch,
          sinceCompaction: {
            input: addUsageCount(previous.sinceCompaction.input, message.usage.input),
            output: addUsageCount(previous.sinceCompaction.output, message.usage.output),
            cacheRead: addUsageCount(previous.sinceCompaction.cacheRead, message.usage.cacheRead),
            cacheWrite: addUsageCount(previous.sinceCompaction.cacheWrite, message.usage.cacheWrite),
          },
        },
      };
    }
    accounted.push(next);
    working = mergeTranscriptDelta(working, [next]);
  }
  return accounted;
}

function upsertTeamChatMessages(
  current: RawChatMessage[],
  incoming: RawChatMessage[],
): RawChatMessage[] {
  if (incoming.length === 0) return current;
  let next = current;
  for (const message of incoming) {
    // Exact identity (id / seq / preview text) wins; only when nothing matches
    // exactly does the correlation-tuple fallback unify a drifted preview with
    // its durable row, so it can never displace a better match further down.
    let index = next.findIndex((candidate) => sameTranscriptMessage(candidate, message));
    if (index < 0) {
      index = next.findIndex((candidate) => sameOrCollidingTranscriptMessage(candidate, message));
    }
    if (index >= 0) {
      if (next[index].messageId === message.messageId) continue;
      const existingIsPreview = next[index].messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX);
      const incomingIsPreview = message.messageId?.startsWith(LIVE_TEAM_CHAT_MESSAGE_PREFIX);
      if (!existingIsPreview && incomingIsPreview) continue;
      if (next === current) next = [...current];
      next[index] = message;
      continue;
    }
    if (next === current) next = [...current];
    next.push(message);
  }
  return next;
}

function mapToolTeamChatMessages(
  toolName: string,
  toolCallId: string,
  descriptors: unknown,
): RawChatMessage[] {
  const normalizedToolName = toolName.replace(/^oc_/, "");
  if (
    normalizedToolName !== "agent_chat" &&
    normalizedToolName !== "sessions_send" &&
    normalizedToolName !== "teammate_message"
  ) {
    return [];
  }
  if (!Array.isArray(descriptors)) return [];
  const raw = descriptors.map((descriptor, index) => {
    const record = descriptor && typeof descriptor === "object" && !Array.isArray(descriptor)
      ? descriptor as Record<string, unknown>
      : {};
    return {
      role: "user",
      content: record.message,
      timestamp: Date.now(),
      teamChat: record.teamChat,
      provenance: record.provenance,
      __playerOne: {
        id: `${LIVE_TEAM_CHAT_MESSAGE_PREFIX}${toolCallId}:${index}`,
      },
    };
  });
  return mapRawChatMessages(raw).filter((message) => Boolean(message.teamChat));
}

interface PushedTranscriptMessage {
  message: RawChatMessage;
  version: number;
}

/**
 * Build an in-progress assistant message from streaming state. The text is
 * the current API message's (the runtime starts a fresh buffer after each
 * tool call; earlier messages reach the card as durable rows), so it goes
 * first and the run's tools follow it.
 */
function buildStreamingMessage(
  text: string,
  tools: ActiveTool[],
  createdAt = new Date(),
  reasoning = "",
): RawChatMessage {
  const blocks: ChatContentBlock[] = [];

  // Reasoning streams ahead of the answer, so it leads the overlay the way a
  // durable thinking block leads its assistant row.
  if (reasoning) {
    blocks.push({ type: "thinking", thinking: reasoning });
  }
  if (text) {
    blocks.push({ type: "text", text });
  }

  for (const tool of tools) {
    blocks.push({
      type: "tool_use",
      id: tool.toolCallId,
      name: tool.toolName,
      input: tool.args,
    });
    if (tool.done) {
      blocks.push({
        type: "tool_result",
        tool_use_id: tool.toolCallId,
        content: tool.result == null
          ? ""
          : typeof tool.result === "string"
            ? tool.result
            : JSON.stringify(tool.result),
        is_error: tool.isError,
      });
    }
  }

  return {
    role: "assistant",
    content: blocks,
    createdAt,
    liveTail: true,
  };
}

function liveToolFrameKey(payload: AgentEventPayload): string | null {
  const seq = payload.seq;
  if (typeof seq === "number" && Number.isFinite(seq)) {
    return `${payload.runId}:${seq}`;
  }
  const toolCallId = payload.data?.toolCallId;
  const phase = payload.data?.phase;
  if (!toolCallId || !phase || phase === "update") return null;
  return `${payload.runId}:${toolCallId}:${phase}`;
}

/**
 * Rebuild attachment blocks from the attachment manifest stored in the
 * user message text. This keeps attachments reload-safe without relying
 * on localStorage or special-case image workspaces.
 */
async function injectPersistedAttachments(
  messages: RawChatMessage[],
  gw: GatewayClient,
): Promise<RawChatMessage[]> {
  let changed = false;
  const result: RawChatMessage[] = [];

  for (const original of messages) {
    if (original.role !== "user" && original.role !== "assistant") {
      result.push(original);
      continue;
    }
    let msg = original;
    // An older channel message's files, named by media-store path.
    if (msg.role === "user") {
      const hydrated = await hydrateMediaPathBlocks(msg.content, (mediaPath) =>
        buildSignedMediaFileUrl(gw, mediaPath),
      );
      if (hydrated) {
        msg = { ...msg, content: hydrated };
        changed = true;
      }
    }

    const rawText =
      typeof msg.content === "string"
        ? msg.content
        : msg.content
            .filter((block) => block.type === "text" && typeof block.text === "string")
            .map((block) => block.text ?? "")
            .join("\n");
    const { text, attachments: rawAttachments } = extractAttachmentManifest(rawText);
    if (rawAttachments.length === 0) {
      result.push(msg);
      continue;
    }

    // Deduplicate by path (dual-eval can produce duplicate manifests)
    const seenPaths = new Set<string>();
    const attachments = rawAttachments.filter((ref) => {
      if (seenPaths.has(ref.path)) return false;
      seenPaths.add(ref.path);
      return true;
    });

    const mediaBlocks: ChatContentBlock[] = [];
    for (const ref of attachments) {
      try {
        const url = await buildSignedWorkspaceFileUrl(gw, ref, {
          download: !ref.mimeType.startsWith("image/") && !ref.mimeType.startsWith("audio/"),
          fileName: ref.fileName,
        });
        mediaBlocks.push(buildAttachmentContentBlock(ref, url));
      } catch {
        // Skip unreachable media
      }
    }

    // Every block of the row survives except the manifest's own markup and
    // any inline media it replaces: a screenshot step keeps its tool call and
    // its thinking (see rebuildManifestRowContent).
    const nextContent = rebuildManifestRowContent(msg.content, mediaBlocks);

    result.push({
      ...msg,
      content: nextContent.length > 0 ? nextContent : text,
    });
    changed = true;
  }

  return changed ? result : messages;
}

/** Build an optimistic preview and stamp BOTH identities on it.
 *
 *  `messageId` gives the pre-persist row a stable identity of its own.
 *  `clientId` is the correlation the DURABLE transcript echo carries as well,
 *  so `stableMessageId` resolves both to one assistant-ui id and the bubble
 *  settles in place instead of unmounting and rebuilding when the transcript
 *  row lands. Without the clientId the card remounted and replayed its
 *  entrance animations, popping the operator avatar a second time. */
export function buildOptimisticUserMessage(
  pendingId: string,
  text: string,
  attachments?: RpcAttachment[],
  uiResponse?: UiResponseEnvelope,
): RawChatMessage {
  const message = buildOptimisticUserContent(text, attachments);
  message.messageId = `client:${pendingId}`;
  message.clientId = pendingId;
  message.externalUser = true;
  // A card press: the row says which press it is, so the thread draws it as the answer chip from its first frame
  // rather than as the operator's bubble the runtime's row then replaces at a third of the height (lane cards-answer-jump).
  if (uiResponse) {
    const { uiId, action, round, revision, values, context } = uiResponse;
    message.uiResponse = { uiId, action, round, revision, ...(values ? { values } : {}), ...(context ? { context } : {}) };
  }
  return message;
}

function buildOptimisticUserContent(
  text: string,
  attachments?: RpcAttachment[],
): RawChatMessage {
  if (!attachments?.length) {
    return {
      role: "user",
      content: text,
      createdAt: new Date(),
    };
  }

  const blocks: ChatContentBlock[] = [];
  if (text.trim()) {
    blocks.push({ type: "text", text });
  }

  for (const att of attachments) {
    if (att.mimeType.startsWith("image/")) {
      if (att.url) {
        blocks.push({
          type: "image",
          source: { type: "url", url: att.url },
          url: att.url,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
          origin: att.origin,
        } as ChatContentBlock);
      } else if (att.content) {
        blocks.push({
          type: "image",
          source: {
            type: "base64",
            media_type: att.mimeType,
            data: att.content,
          },
        } as ChatContentBlock);
      } else if ((att.workspaceId && att.path) || att.fileName) {
        // Paperclip pictures travel in the text's manifest with no inline bytes
        // or signed URL (useComposerAttachmentUpload); keep the metadata block
        // so queue previews count them while convertUserContentBlocks still
        // drops data-less images instead of drawing a broken <img>.
        blocks.push({
          type: "image",
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
          origin: att.origin,
        } as ChatContentBlock);
      }
      continue;
    }

    if (att.mimeType.startsWith("audio/")) {
      if (att.url) {
        blocks.push({
          type: "audio",
          source: { type: "url", url: att.url },
          url: att.url,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
        } as ChatContentBlock);
      } else if (att.content) {
        const binary = atob(att.content);
        const bytes = new Uint8Array(binary.length);
        for (let j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j);
        const blob = new Blob([bytes], { type: att.mimeType });
        const blobUrl = URL.createObjectURL(blob);
        blocks.push({
          type: "audio",
          source: { type: "url", url: blobUrl },
          url: blobUrl,
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
          origin: att.origin,
        } as ChatContentBlock);
      } else {
        // A recording still being uploaded has neither a signed URL nor inline
        // bytes -- its blob is in IndexedDB until the send prepares it. Reserve
        // the player frame with an empty URL, the same way a persisted manifest
        // does, so the bubble shows a busy control instead of appearing empty
        // and then popping a player in once the URL lands. The empty string
        // matters: `extractAudioParts` keeps a part only when its url is a
        // string, and the renderer turns "" back into a pending player.
        blocks.push({
          type: "audio",
          source: { type: "url", url: "" },
          url: "",
          fileName: att.fileName,
          mimeType: att.mimeType,
          size: att.size,
          workspaceId: att.workspaceId,
          path: att.path,
          origin: att.origin,
        } as ChatContentBlock);
      }
      continue;
    }

    if (att.url) {
      blocks.push({
        type: "file",
        source: { type: "url", url: att.url },
        url: att.url,
        fileName: att.fileName,
        mimeType: att.mimeType,
        size: att.size,
        workspaceId: att.workspaceId,
        path: att.path,
      } as ChatContentBlock);
    } else if ((att.workspaceId && att.path) || att.fileName || att.content) {
      // Ordinary files carried via the <chat-attachments> manifest have a
      // workspace reference and name rather than a signed URL; keep the file
      // block so waiting-message previews count them and an optimistic bubble
      // can reserve the workspace file card.
      blocks.push({
        type: "file",
        fileName: att.fileName,
        mimeType: att.mimeType,
        size: att.size,
        workspaceId: att.workspaceId,
        path: att.path,
      } as ChatContentBlock);
    }
  }

  return {
    role: "user",
    content: blocks.length > 0 ? blocks : text,
    createdAt: new Date(),
    voiceTranscriptionPending: attachments.some(
      (attachment) => attachment.origin === "voice-recorder",
    ),
  };
}

/**
 * Above this a recording goes through the runtime's long-audio pipeline, which
 * segments it, checkpoints the segments and survives a restart. Matches the
 * runtime's own direct-versus-segmented split (`DEFAULT_MAX_BYTES.audio`).
 */
const VOICE_NOTE_INLINE_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Work the runtime must do before a turn can start, which forces the durable
 * queue and therefore a fresh turn. Only a long recording qualifies: it needs
 * segmented transcription that no single request should hold open.
 *
 * A short voice note deliberately does not. It rides the ordinary path, gets
 * decoded on arrival, and reaches the queue as plain text -- so whether it
 * opens a new turn or steers the running one is decided by the same rules as
 * typing, and nothing about the message has to declare which.
 *
 * Nothing else belongs here, and images least of all. Inlining a photo puts its
 * bytes in the request and then in the cached prefix, where every later turn
 * pays for it again, to show the model something it may never need to look at.
 * Paperclip audio is an ordinary file too: the operator may want it converted
 * or stored, so transcribing it uninvited guesses wrong and bills for the guess.
 */
function needsGatewayPreparation(attachment: RpcAttachment): boolean {
  return attachment.mimeType.startsWith("audio/") &&
    attachment.origin === "voice-recorder" &&
    (attachment.size ?? 0) > VOICE_NOTE_INLINE_MAX_BYTES;
}

function isDurableAttachmentReferenceSend(attachments?: RpcAttachment[]): boolean {
  const prepared = attachments?.filter(needsGatewayPreparation) ?? [];
  return prepared.length > 0 && prepared.every(
    (attachment) => Boolean(attachment.workspaceId && attachment.path),
  );
}

function deleteLocalVoiceJobIds(jobIds: readonly string[]): void {
  if (jobIds.length === 0) return;
  const store = getVoiceMediaStore();
  void Promise.allSettled(jobIds.map((jobId) => store.deleteJob(jobId)));
}

function stringifyRunError(raw: unknown, fallback = "The agent run failed."): string {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object") {
    const message = (raw as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
    try {
      const json = JSON.stringify(raw, null, 2);
      if (json && json !== "{}") return json;
    } catch {
      // Fall through to fallback.
    }
  }
  return fallback;
}

function responseHasPersistedChatFailure(response: { error?: unknown }): boolean {
  if (!response.error || typeof response.error !== "object") return false;
  const details = (response.error as { details?: unknown }).details;
  return Boolean(
    details &&
    typeof details === "object" &&
    (details as { chatFailurePersisted?: unknown }).chatFailurePersisted === true,
  );
}

type InlineUserTurnRejection = {
  attemptedBytes: number;
  limitBytes: number;
};

function readInlineUserTurnRejection(response: {
  error?: unknown;
  payload?: unknown;
}): InlineUserTurnRejection | null {
  const candidates = [response.error, response.payload];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    const details =
      record.details && typeof record.details === "object" && !Array.isArray(record.details)
        ? (record.details as Record<string, unknown>)
        : record;
    const typed =
      details.inlineUserTurnRejected === true ||
      details.code === "inline_user_turn_rejected" ||
      record.error === "inline_user_turn_rejected";
    if (!typed) continue;
    const attemptedBytes = details.attemptedBytes;
    const limitBytes = details.limitBytes;
    if (
      typeof attemptedBytes === "number" &&
      Number.isSafeInteger(attemptedBytes) &&
      attemptedBytes >= 0 &&
      typeof limitBytes === "number" &&
      Number.isSafeInteger(limitBytes) &&
      limitBytes >= 0
    ) {
      return { attemptedBytes, limitBytes };
    }
  }
  return null;
}

/**
 * The runtime's sentence for refusing the owner's message in a chat another
 * instance started, or null for any other answer. Known by its typed code and
 * never by its words: `chat.appendMessage` answers `{ error:
 * "no_return_channel", message }` as its payload
 * (`runtime/src/gateway/server-methods/chat-append.ts`). Without a sentence it
 * is not one: the page has no words of its own for this.
 */
const HOSTED_OWNER_REFUSAL_CODE = "no_return_channel";

function readHostedOwnerRefusal(response: { error?: unknown; payload?: unknown }): string | null {
  for (const candidate of [response.payload, response.error]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    if (record.error !== HOSTED_OWNER_REFUSAL_CODE) continue;
    return typeof record.message === "string" && record.message.trim() ? record.message.trim() : null;
  }
  return null;
}

/** A rejection retries can never fix: explain it on the row, not just in a toast. */
const UNKNOWN_AGENT_DELIVERY_ISSUE =
  "This chat’s agent no longer exists, so the message can’t be delivered. Remove it from the queue, or start a new chat with an existing agent.";

/**
 * Whether a send can never succeed as sent. The runtime's own answer refusing the request (`INVALID_REQUEST`, such as
 * a harness that cannot be started for this chat) is: its message goes on the row word for word, and the queue waits
 * for the person (T-5c0e7f3a91d2: Frank's three messages to agy-pc showed only "Message not sent. Kept in queue.").
 * No answer at all (a `GatewayRequestError`: a timeout, a dropped connection) is never permanent.
 */
const SEND_REFUSALS_THAT_CLEAR: ReadonlySet<string> = new Set([
  "peer_unreachable",
  "no_transport",
  "grant_budget_exceeded",
]);

/** Refusals of a message's own picks. The person has to read why, also where the reason can clear by itself. */
const PICK_REFUSALS: ReadonlySet<string> = new Set(["picked_model_refused", "picks_refused"]);

/** The server's own sentence for a refused send, or null where the page says what happened instead. */
function permanentSendRejectionIssue(error: unknown): string | null {
  const message = stringifyRunError(error, "").toLowerCase();
  if (message.includes("unknown agent id")) return UNKNOWN_AGENT_DELIVERY_ISSUE;
  if (!error || typeof error !== "object" || error instanceof Error) return null;
  const answer = error as { code?: unknown; message?: unknown; details?: { reason?: unknown } };
  const reason = typeof answer.details?.reason === "string" ? answer.details.reason : "";
  if (answer.code !== "INVALID_REQUEST" && !PICK_REFUSALS.has(reason)) return null;
  // Refusals that can clear by themselves: another instance that did not answer, could not be reached yet, or is
  // limiting this connection for now (`a2a/dispatch/remote-execution.ts`). They keep the old handling.
  if (SEND_REFUSALS_THAT_CLEAR.has(reason)) return null;
  return typeof answer.message === "string" && answer.message.trim() ? answer.message.trim() : null;
}

/** For the composer, whose text it is put back in. A card says for itself why its answer was not sent (UiCardEntry.tsx). */
function recoverableSendToast(error: unknown): string {
  const message = stringifyRunError(error, "").toLowerCase();
  if (
    message.includes("not connected") ||
    message.includes("disconnected") ||
    message.includes("connection closed")
  ) {
    return "Not connected. Your message was put back in the input.";
  }
  if (message.includes("timed out") || message.includes("timeout")) {
    return "Request timed out. Your message was put back in the input.";
  }
  if (message.includes("runid") || message.includes("invalid response")) {
    return "Invalid response from the chat service. Your message was put back in the input.";
  }
  return "Message not sent. Your message was put back in the input.";
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useChatSync(
  sessionKey: string | null,
  options?: UseChatSyncOptions,
): UseChatSyncResult {
  const gateway = useGateway();
  const pollInterval = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL;
  const transformRef = useRef(options?.transformAssistantText);
  transformRef.current = options?.transformAssistantText;
  const onToolCompleteRef = useRef(options?.onToolComplete);
  onToolCompleteRef.current = options?.onToolComplete;
  const onRunCompleteRef = useRef(options?.onRunComplete);
  onRunCompleteRef.current = options?.onRunComplete;
  const onInlineUserTurnRejectedRef = useRef(options?.onInlineUserTurnRejected);
  onInlineUserTurnRejectedRef.current = options?.onInlineUserTurnRejected;
  const remoteAgentRef = useRef(options?.remoteAgent === true);
  remoteAgentRef.current = options?.remoteAgent === true;
  const hostedChatRef = useRef(options?.hostedChat === true);
  hostedChatRef.current = options?.hostedChat === true;
  const [itemWindow] = useState(options?.itemWindow === true);
  const onHostedOwnerRefusedRef = useRef(options?.onHostedOwnerRefused);
  onHostedOwnerRefusedRef.current = options?.onHostedOwnerRefused;
  const onQueuedSessionSettingsRemovedRef = useRef(options?.onQueuedSessionSettingsRemoved);
  onQueuedSessionSettingsRemovedRef.current = options?.onQueuedSessionSettingsRemoved;
  const onQueuedSessionSettingsAppliedRef = useRef(options?.onQueuedSessionSettingsApplied);
  onQueuedSessionSettingsAppliedRef.current = options?.onQueuedSessionSettingsApplied;

  // Mount-time seed: SessionContext's messages when it owns this session (the
  // continue-session flow), otherwise the short-lived transcript cache written
  // when this chat last closed (revisit flow). Either way the authoritative
  // open below still runs and replaces it -- the seed is only the first paint.
  // `fromCache` marks the revisit source, whose rows are exact enough for the
  // thread's instant reveal.
  const [transcriptSeedSource] = useState<{
    messages: RawChatMessage[] | null;
    fromCache: boolean;
  }>(() => {
    if (options?.initialMessages?.length) {
      return { messages: options.initialMessages, fromCache: false };
    }
    const cached = sessionKey ? readTranscriptSeed(gateway, sessionKey) : null;
    return { messages: cached, fromCache: cached !== null };
  });
  const transcriptSeed = transcriptSeedSource.messages;
  const seededFromRevisitCache =
    transcriptSeedSource.fromCache && (transcriptSeed?.length ?? 0) > 0;
  // Canonical messages from server
  const [serverMessages, setServerMessages] = useState<RawChatMessage[]>(
    () => transcriptSeed ?? [],
  );
  // True until the first authoritative fetch resolves for this session. The hook
  // remounts per session (ChatArtifactWorkspace keys on the session key) so this
  // re-initialises each open. A seeded session starts false -- it already has
  // content to show, so no skeleton.
  const [isLoadingHistory, setIsLoadingHistory] = useState(
    () => (transcriptSeed?.length ?? 0) === 0,
  );
  // Seeded messages provide an immediate paint, but they are not the complete
  // autoplay baseline until the authoritative history and subscription
  // boundary has closed the opening race. Key the state so a session switch
  // reads false synchronously, before the new session's first effect runs.
  const [initialHistoryState, setInitialHistoryState] = useState<{
    sessionKey: string | null;
    ready: boolean;
  }>(() => ({ sessionKey, ready: false }));
  const initialHistoryReady = sessionKey === null || (
    initialHistoryState.sessionKey === sessionKey && initialHistoryState.ready
  );
  // Terminal session-not-found latch keyed by sessionKey so switching chats
  // clears it synchronously at render time without a stale-frame flash.
  const [sessionNotFoundState, setSessionNotFoundState] = useState<{
    sessionKey: string | null;
    notFound: boolean;
  }>(() => ({ sessionKey, notFound: false }));
  const sessionNotFound = sessionKey !== null && (
    sessionNotFoundState.sessionKey === sessionKey && sessionNotFoundState.notFound
  );
  const sessionNotFoundKeyRef = useRef<string | null>(null);
  if (sessionNotFoundKeyRef.current !== null && sessionNotFoundKeyRef.current !== sessionKey) {
    sessionNotFoundKeyRef.current = null;
  }
  // Older history pages loaded on demand via chat.history.page (server-backed
  // pagination beyond the polled tail). Kept separate from serverMessages so the
  // poll / stream / merge logic is completely untouched; combined only at render
  // time. Strictly older than serverMessages, so they never overlap the
  // optimistic / streaming tail. Reset when the session changes.
  const [olderMessages, setOlderMessages] = useState<RawChatMessage[]>([]);
  const olderMessagesRef = useRef<RawChatMessage[]>([]);
  olderMessagesRef.current = olderMessages;
  const atHistoryStartKeyRef = useRef<string | null>(null);
  const [olderHistoryPossibleState, setOlderHistoryPossibleState] = useState<{ sessionKey: string | null; possible: boolean }>(
    () => ({ sessionKey, possible: (transcriptSeed?.length ?? 0) > 0 }),
  );
  const olderHistoryPossible = sessionKey !== null && olderHistoryPossibleState.sessionKey === sessionKey && olderHistoryPossibleState.possible;
  const setOlderHistoryPossible = useCallback((key: string, possible: boolean) => {
    atHistoryStartKeyRef.current = possible ? null : key;
    setOlderHistoryPossibleState((prev) => (prev.sessionKey === key && prev.possible === possible ? prev : { sessionKey: key, possible }));
  }, []);
  const coverIfAtStart = useCallback((key: string, prev: RawChatMessage[], next: RawChatMessage[]): RawChatMessage[] => {
    if (atHistoryStartKeyRef.current !== key || olderMessagesRef.current.length > 0 || next.length === 0) return next;
    if (tailEvictedOldest(prev, next)) { setOlderHistoryPossible(key, true); return next; }
    return coverSeqsBelow(next, minTranscriptSeq(next) ?? 1);
  }, [setOlderHistoryPossible]);
  // One explicit deep-link window. It is combined only for rendering and is
  // never consulted by cursor convergence or load-older paging.
  const [navigationMessages, setNavigationMessages] = useState<RawChatMessage[]>([]);
  const navigationMessagesRef = useRef<RawChatMessage[]>([]);
  navigationMessagesRef.current = navigationMessages;
  const entryWindowFlightsRef = useRef<Map<string, EntryWindowFlight>>(new Map());
  const entryWindowRequestSequenceRef = useRef(0);
  const serverMessagesRef = useRef<RawChatMessage[]>(serverMessages);
  serverMessagesRef.current = serverMessages;
  const initialHistoryStateRef = useRef(initialHistoryState);
  initialHistoryStateRef.current = initialHistoryState;
  const pushedTranscriptMessagesRef = useRef<Map<string, PushedTranscriptMessage>>(new Map());
  const pushedTranscriptVersionRef = useRef(0);
  const provisionalTeamChatMessagesRef = useRef<Map<string, RawChatMessage>>(new Map());
  const terminalTeamChatReconcileRef = useRef(false);
  const historyFetchSequenceRef = useRef(0);
  const latestAppliedHistoryFetchRef = useRef(0);
  const historyCursorRef = useRef<TranscriptCursor | null>(null);
  const transcriptSyncEpochRef = useRef(0);
  const transcriptSyncEpochKeyRef = useRef(sessionKey);
  const transcriptSyncInFlightRef = useRef<TranscriptSyncFlight | null>(null);
  const pendingTranscriptSyncRef = useRef<PendingTranscriptSync | null>(null);
  const requestTranscriptSyncRef = useRef<((
    mode: TranscriptSyncMode,
    reason: string,
    historyFetcher?: HistoryFetcher,
  ) => Promise<RawChatMessage[] | null>) | null>(null);
  const targetedMessageSubscriptionSupportedRef = useRef<boolean | null>(null);
  const earlyChatOpenClaimRef = useRef<EarlyChatOpenClaim | null>(null);
  const lastPushedTranscriptSeqRef = useRef(0);
  if (transcriptSyncEpochKeyRef.current !== sessionKey) {
    transcriptSyncEpochKeyRef.current = sessionKey;
    transcriptSyncEpochRef.current += 1;
    pendingTranscriptSyncRef.current = null;
  }
  const loadingOlderRef = useRef<OlderPageFlight | null>(null);
  const olderPageFlightIdRef = useRef(0);
  // Session-level model override from runtime (provider/model)
  const [modelOverride, setModelOverride] = useState<string | null>(null);
  const [modelInitiatedBy, setModelInitiatedBy] = useState<ModelInitiatedBy | null>(null);
  const [modelChosenBy, setModelChosenBy] = useState<ModelChosenBy | null>(null);
  const [sessionThinkingLevel, setSessionThinkingLevel] = useState<string | null>(null);
  const [sessionThinkingLevelIsOverride, setSessionThinkingLevelIsOverride] = useState<
    boolean | null
  >(null);
  const [sessionThinkingLevelSource, setSessionThinkingLevelSource] = useState<string | null>(null);
  const [sessionRouteThinking, setSessionRouteThinking] = useState<Record<string, string> | null>(null);
  const [sessionFastMode, setSessionFastMode] = useState<boolean | null>(null);
  const [a2aRepliesAllowedUntil, setA2aRepliesAllowedUntil] = useState<number | null>(null);
  const [sessionModelFallback, setSessionModelFallback] = useState<SessionModelFallback | null>(
    null,
  );
  const [sessionRouteDecision, setSessionRouteDecision] = useState<RouteDecisionInfo | null>(null);
  const [sessionTemporaryFallback, setSessionTemporaryFallback] =
    useState<TemporaryFallbackNotice | null>(null);
  const [sessionRepinNotice, setSessionRepinNotice] = useState<RepinNotice | null>(null);
  // For the lifecycle handler, which is defined before the settings refresh
  // below: the notice on screen, the run that last reported a fallback, and
  // the refresh itself (wired once it exists).
  const sessionModelFallbackRef = useRef<SessionModelFallback | null>(null);
  sessionModelFallbackRef.current = sessionModelFallback;
  const [sessionAccountBilling, setSessionAccountBilling] = useState<SessionAccountBilling[]>(NO_ACCOUNT_BILLING);
  const lastFallbackRunIdRef = useRef<string | null>(null);
  const refreshSessionSettingsRef = useRef<
    ((key: string, options?: SessionSettingsRefreshOptions) => Promise<void>) | null
  >(null);
  const settingsReReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Every read of the chat's settings, a history read or a settings refresh,
  // takes a generation when it is sent, and applies only if no newer one has
  // applied since: the newest read that answers with settings wins, whichever
  // lands first, and a read that applies nothing, or only placeholders for
  // settings it could not read, leaves the others alone.
  const sessionSettingsReadSeqRef = useRef(0);
  const lastAppliedSettingsGenRef = useRef(0);
  // The chat whose settings are on screen, so a read that cannot say what they
  // are keeps only this chat's, never another's.
  const settingsKeyRef = useRef<string | null>(null);
  const [sessionSettingsKey, setSessionSettingsKey] = useState<string | null>(null);
  // A pending settings re-read belongs to its chat: a switch or unmount drops it.
  useEffect(() => () => {
    if (settingsReReadTimerRef.current) clearTimeout(settingsReReadTimerRef.current);
    settingsReReadTimerRef.current = null;
  }, [sessionKey]);
  // An end-of-run read asked to replace the notice and no fallback frame has
  // come since; a newer read that supersedes it inherits the request.
  const replaceFallbackOnReadRef = useRef(false);
  // The compaction the tab shows from live signals while its durable entries are
  // late (hooks/useLiveCompaction.ts): this tab's own `/compact`, the runtime's
  // announced start and end, a compacting frame, and the chat's activity. It is a
  // module of its own so this file does not grow by its rules. It also owns the
  // chat's "compacting" flag: there is no flag beside the record that only ever
  // got set (the activity paths) and stuck a disabled Stop on a tab that loaded
  // during a compaction no run was in, so the flag ends when the record does,
  // by its end event, its quiet readings, its entries or its cap.
  const liveCompactionState = useLiveCompaction({ gateway, sessionKey, messages: serverMessages });
  const {
    begin: liveCompactionBegin,
    settle: liveCompactionSettle,
    onStart: liveCompactionStarted,
    onEnd: liveCompactionEnded,
    onCompacting: liveCompactionSeen,
    onStopped: liveCompactionStopped,
  } = liveCompactionState;
  // This tab's own `/compact`. The runtime answers a chat.send at once ("accepted") and compacts after it, and the
  // chat is not working in the way a reply is: nothing here makes the working state (a running turn, the empty reply
  // placeholder) for it. While the send's answer is still on its way its run is not known, so any run is taken for it
  // (`compactSendInFlightRef`, a moment); once the answer names the run, only that run is
  // (`compactRunIdRef`, until the send settles), so the next message the person sends is a reply to wait for like any.
  // A tab that did not send it knows neither: it adopts the accepted push as a running turn, and drops the empty reply
  // that makes when the compaction's record begins (below, with the streaming message).
  const compactSendInFlightRef = useRef(false);
  const compactRunIdRef = useRef<string | null>(null);
  // The runtime's stuck-turn notice (#778). The ref keeps the per-event clear
  // below to a comparison: a live delta must not cost a state update.
  const [replyStuck, _setReplyStuck] = useState<ReplyStuck>(false);
  const replyStuckRef = useRef<ReplyStuck>(false);
  const setReplyStuck = useCallback((v: ReplyStuck) => {
    if (replyStuckRef.current === v) return;
    replyStuckRef.current = v;
    _setReplyStuck(v);
  }, []);
  const [cooldownWait, setCooldownWait] = useState<CooldownWaitInfo | null>(null);
  const { damagedChat, noteDamagedChat } = useDamagedChat(sessionKey);
  // Streaming state
  const [isRunning, _setIsRunning] = useState(false);
  const isRunningRef = useRef(false);
  const setIsRunning = useCallback((v: boolean) => {
    const wasRunning = isRunningRef.current;
    isRunningRef.current = v;
    if (v && !wasRunning) runAdoptedAtRef.current = Date.now();
    if (!v) {
      // A compaction in the run that stopped, that no start has named, is over with it.
      liveCompactionStopped();
      setReplyStuck(false);
    }
    _setIsRunning(v);
  }, [liveCompactionStopped, setReplyStuck]);
  const streamTextRef = useRef("");           // Full target text from runtime
  const displayedTextRef = useRef("");        // Currently displayed (animated) text
  const streamToolsRef = useRef<ActiveTool[]>([]);
  // The model's reasoning so far, from the runtime's `thinking` stream (sent
  // only when the session's reasoning level is "stream").
  const streamReasoningRef = useRef("");
  // What the overlay held when it split at a delivered interruption, so a
  // late frame of that closed message is not drawn again (T-50c00f0f7f3d).
  const closedStreamTextRef = useRef<ClosedStreamText | null>(null);
  const liveToolFramesRef = useRef<Set<string>>(new Set());
  const lastEmittedRef = useRef({ text: "", toolCount: 0, toolsDone: 0, reasoningLen: 0 });
  const [streamingMessage, setStreamingMessage] = useState<RawChatMessage | null>(null);
  // A compaction's record begins while an empty reply placeholder stands: a tab that did not send the `/compact` and
  // adopted its accepted push as a running turn, or a turn that compacts before its first words. The card says what is
  // happening, and an empty reply beside it is the working state the chat shows for no compaction, so it goes. One that
  // has begun to fill is the turn's own and stays.
  const streamingMessageRef = useRef<RawChatMessage | null>(null);
  streamingMessageRef.current = streamingMessage;
  const {
    replies: stoppedReplies,
    repliesRef: stoppedRepliesRef,
    keep: keepStopped,
    forget: forgetStopped,
    settle: settleStopped,
  } = useStoppedReplies(sessionKey);
  const liveCompactionOn = liveCompactionState.compacting;
  // Read by the send path: a message sent while the chat compacts goes to the server queue at once, never as a bubble
  // that the server then answers "queued" and the panel takes back (a half-second flash).
  const liveCompactionOnRef = useRef(liveCompactionOn);
  liveCompactionOnRef.current = liveCompactionOn;
  useEffect(() => {
    if (!liveCompactionOn) return;
    const placeholder = streamingMessageRef.current;
    if (!placeholder || !isEmptyReplyPlaceholder(placeholder)) return;
    chatDebug.log("state", "compaction-placeholder-dropped", { sessionKey },
      "an empty reply placeholder stood when the compaction's record began");
    setStreamingMessage(null);
  }, [liveCompactionOn, sessionKey]);
  const activeRunIdRef = useRef<string | null>(null);
  const cancelledRunIdsRef = useRef<Set<string>>(new Set());
  const streamGenRef = useRef(0);  // bumped on each new run; guards stale cleanup
  const autoContinuationPendingRef = useRef<AutoContinuationPendingState | null>(null);
  const autoContinuationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWsEventRef = useRef(0);  // timestamp of last WebSocket event for this session
  const lastWatchdogActivityProbeAtRef = useRef(0);
  const lastRunClearedAtRef = useRef(0);  // when we last cleared isRunning (prevents fetch bounce)
  // Which run that clear ended, when known, and in which chat: a post-end
  // activity reading that names another run is a new one (T-614c41700827).
  const lastClearedRunRef = useRef<ClearedRun | null>(null);
  const runAdoptedAtRef = useRef(0);  // when the current run was adopted (for quiet-run reconciliation)
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const animFrameRef = useRef<number | null>(null);
  // When the last reveal frame ran; null between bursts (see animateText).
  const lastRevealFrameAtRef = useRef<number | null>(null);
  // When the reveal caught up with the model, perhaps in the middle of a word.
  const caughtUpAtRef = useRef<number | null>(null);

  // Polling state
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollBackoffRef = useRef(pollInterval);
  const lastMsgCountRef = useRef(0);
  const forceNextFetchRef = useRef(false);
  const isMountedRef = useRef(true);
  const [optimisticSends, setOptimisticSends] = useState<OptimisticIdleSend[]>([]);
  const optimisticSendsRef = useRef<OptimisticIdleSend[]>([]);
  /** Per chat, the last `chat.queue.enqueue` of a message still on its way: the next one waits for it. */
  const serverEnqueueTailsRef = useRef(new Map<string, Promise<void>>());
  const [composerQueue, setComposerQueue] = useState<QueueSnapshot>(() =>
    emptyQueueSnapshot(sessionKey ?? ""),
  );
  const composerQueueRef = useRef<QueueSnapshot>(emptyQueueSnapshot(sessionKey ?? ""));
  const [gatewayConnected, setGatewayConnected] = useState<boolean>(
    () => gateway.status === "connected",
  );
  const isQueuePaused = composerQueue.paused;
  const queuePauseReason: QueuePauseReason | null = composerQueue.paused
    ? composerQueue.pauseReason
    : null;
  const isQueueReconnecting = !gatewayConnected;
  /** Set when an open returned an empty pending snapshot; spent by the first
   *  pushed row, which proves the transcript has become readable (#481). */
  const pendingOpenRecoveryRef = useRef(false);
  const queuedSendGraceUntilRef = useRef(0);
  const mutationReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledMutationSyncRef = useRef<{ mode: TranscriptSyncMode; reasons: Set<string> } | null>(null);
  const activityReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileSessionActivityRef = useRef<
    ((reason: string, syncTranscriptWhenActive?: boolean) => Promise<void>) | null
  >(null);
  const [editingQueuedId, _setEditingQueuedId] = useState<string | null>(null);
  const editingQueuedIdRef = useRef<string | null>(null);

  const syncOptimisticSends = useCallback((next: OptimisticIdleSend[]) => {
    optimisticSendsRef.current = next;
    setOptimisticSends(next);
  }, []);

  const { joining, bubbleHeld, queueChanged } = useJoiningQueueRows(sessionKey);
  const applyServerQueueSnapshot = useCallback((snapshot: QueueSnapshot | null) => {
    if (!snapshot) return;
    const activeKey = sessionKeyRef.current;
    if (!activeKey || snapshot.sessionKey !== activeKey) return;
    const current = composerQueueRef.current;
    if (!shouldApplyQueueSnapshot(current, snapshot)) return;

    const hadSettingsBarrier = current.items.some(
      (item) => item.kind === "session-settings" && item.state !== "applying",
    );
    const hadApplyingSettings = current.items.some(
      (item) => item.kind === "session-settings" && item.state === "applying",
    );
    const hasSettingsBarrier = snapshot.items.some(
      (item) => item.kind === "session-settings",
    );
    composerQueueRef.current = snapshot;
    setComposerQueue(snapshot);
    queueChanged(current, snapshot, (id) =>
      serverMessagesRef.current.some((message) => durableEchoClientId(message) === id),
    );

    // If an idle send raced another device's run and the server moved it onto
    // the composer queue, drop its optimistic timeline preview so it never
    // renders in both the transcript and the queue panel.
    if (optimisticSendsRef.current.length > 0 && snapshot.items.length > 0) {
      const queuedIds = new Set(snapshot.items.map((item) => item.idempotencyKey));
      if (optimisticSendsRef.current.some((pending) => queuedIds.has(pending.id))) {
        syncOptimisticSends(
          optimisticSendsRef.current.filter((pending) => !queuedIds.has(pending.id)),
        );
      }
    }

    if (hadSettingsBarrier && !hasSettingsBarrier) {
      onQueuedSessionSettingsRemovedRef.current?.();
    } else if (hadApplyingSettings && !hasSettingsBarrier) {
      onQueuedSessionSettingsAppliedRef.current?.();
    }
  }, [queueChanged, syncOptimisticSends]);

  const resetStreamState = useCallback(() => {
    streamTextRef.current = "";
    displayedTextRef.current = "";
    streamToolsRef.current = [];
    streamReasoningRef.current = "";
    lastEmittedRef.current = { text: "", toolCount: 0, toolsDone: 0, reasoningLen: 0 };
  }, []);

  // At a stop: what is on screen of the reply stays there until its saved words have been read. Called before the live
  // reply is dropped, in the same update. A command's "Running ..." line is no reply and is not kept.
  const keepStoppedReply = useCallback(() => {
    if (!streamTextRef.current && streamToolsRef.current.length === 0) return;
    const reply = captureStoppedReply({
      shown: streamingMessageRef.current,
      rows: serverMessagesRef.current,
      pendingSendId: optimisticSendsRef.current.filter((pending) => !pending.queueItem).at(-1)?.id,
    });
    if (reply) keepStopped(reply);
  }, [keepStopped]);

  const acknowledgePendingSendsFromMessages = useCallback((
    messages: RawChatMessage[],
    source: string,
  ) => {
    const clientIds = new Set<string>();
    const hiddenInputKinds = new Set<NonNullable<RawChatMessage["coveredHiddenInputs"]>[number]>();
    for (const message of messages) {
      const echoClientId = durableEchoClientId(message);
      if (echoClientId) {
        clientIds.add(echoClientId);
      }
      for (const clientId of message.coveredClientIds ?? []) {
        clientIds.add(clientId);
      }
      for (const kind of message.coveredHiddenInputs ?? []) {
        hiddenInputKinds.add(kind);
      }
    }
    const activeRunId = activeRunIdRef.current;
    // The transcript as this call knows it: what the page holds and what came in.
    let knownRowsCache: RawChatMessage[] | undefined;
    const knownRows = () => (knownRowsCache ??= [...serverMessagesRef.current, ...messages]);
    const liveOverlay = (): LiveOverlay => ({
      text: streamTextRef.current,
      reasoning: streamReasoningRef.current,
      tools: streamToolsRef.current,
    });
    // The live overlay is cumulative for the whole run. Once a durable person's
    // row becomes part of the transcript inside the run, none of the text or
    // tool activity collected before that boundary may be appended behind it.
    // Clear only the overlay accumulators: the run stays active and the next
    // assistant/tool frame starts a fresh post-interruption activity block.
    const splitLiveOverlay = (rowsBeforeInterruption: RawChatMessage[], ids: string[], event: string) => {
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      // The closed message's last frame may still be held by the gateway's
      // text coalescer; remember what it extends so it is not drawn again.
      if (activeRunId) {
        closedStreamTextRef.current = closeStreamText(
          activeRunId,
          { text: streamTextRef.current, reasoning: streamReasoningRef.current },
          rowsBeforeInterruption,
        );
      }
      resetStreamState();
      setStreamingMessage(null);
      chatDebug.log(
        "state",
        event,
        {
          sessionKey: sessionKeyRef.current ?? undefined,
          runId: activeRunId ?? undefined,
          data: { source, clientIds: ids },
        },
        ids.join(","),
      );
    };

    // Split the live overlay when a mid-turn user row lands while a run is
    // active: either a server-steered item for this chat or a foreign
    // interruption (teammate, another device, channel) whose prior overlay is
    // already durable above it (07/13 and T-50c00f0f7f3d).
    if (isRunningRef.current) {
      const steeredInterruptIds = new Set(
        composerQueueRef.current.items
          .filter(
            (item) =>
              item.kind === "message" &&
              (item.state === "steered" || item.state === "read") &&
              item.idempotencyKey !== activeRunId,
          )
          .map((item) => item.idempotencyKey),
      );
      const deliveredServerInterrupt = [...clientIds].filter((id) => steeredInterruptIds.has(id));
      if (deliveredServerInterrupt.length > 0) {
        const interruptionSet = new Set(deliveredServerInterrupt);
        const interruptionAt = knownRows().findIndex((row) => {
          const clientId = durableEchoClientId(row);
          return clientId != null && interruptionSet.has(clientId);
        });
        splitLiveOverlay(
          interruptionAt < 0 ? knownRows() : knownRows().slice(0, interruptionAt),
          deliveredServerInterrupt,
          "stream-split-at-delivered-interruption",
        );
      } else {
        const overlay = liveOverlay();
        if (!isOverlayEmpty(overlay)) {
          // Idle sends only: a busy send's echo is a steered or queued row, judged as before it had a pending row.
          const ownIdleIds = new Set(
            optimisticSendsRef.current.filter((pending) => !pending.queueItem).map((pending) => pending.id),
          );
          const at = findForeignInterruption(
            knownRows(),
            messages,
            (clientId) => ownIdleIds.has(clientId) || clientId === activeRunId,
          );
          const before = at < 0 ? null : knownRows().slice(0, at);
          if (before && isOverlayDurable(overlay, before)) {
            const row = knownRows()[at];
            splitLiveOverlay(
              before,
              [row.clientId ?? row.messageId ?? "?"],
              "stream-split-at-foreign-interruption",
            );
          }
        }
      }
    }

    if (clientIds.size === 0 && hiddenInputKinds.size === 0) return;
    const isAcknowledged = (pending: OptimisticIdleSend) => {
      if (clientIds.has(pending.id)) return true;
      const hiddenInputKind = classifyHiddenSyntheticInput(pending.text);
      return hiddenInputKind ? hiddenInputKinds.has(hiddenInputKind) : false;
    };
    const acknowledged = optimisticSendsRef.current
      .filter(isAcknowledged)
      .map((pending) => pending.id);
    if (acknowledged.length === 0) return;

    syncOptimisticSends(
      optimisticSendsRef.current.filter((pending) => !isAcknowledged(pending)),
    );
    chatDebug.log(
      "ui",
      "send-durably-acknowledged",
      {
        sessionKey: sessionKeyRef.current ?? undefined,
        data: { source, clientIds: acknowledged },
      },
      acknowledged.join(","),
    );
  }, [resetStreamState, syncOptimisticSends]);

  const settleTimelinePreviewAnchors = useCallback((
    snapshotMessages: RawChatMessage[],
    latestSeq: number,
  ) => {
    const predecessor = snapshotMessages.at(-1);
    let changed = false;
    const next = optimisticSendsRef.current.map((pending) => {
      if (!pending.previewAnchorPending) return pending;
      changed = true;
      return {
        ...pending,
        previewAfterSeq: Math.max(pending.previewAfterSeq ?? 0, latestSeq),
        previewAfterMessageId: predecessor?.messageId,
        previewStartsTimeline: predecessor ? undefined : true,
        previewAnchorPending: undefined,
      };
    });
    if (changed) syncOptimisticSends(next);
  }, [syncOptimisticSends]);

  const setEditingQueuedId = useCallback((next: string | null) => {
    editingQueuedIdRef.current = next;
    _setEditingQueuedId(next);
  }, []);

  const ingestToolTeamChatEvent = useCallback((payload: AgentEventPayload) => {
    const data = payload.data;
    const toolCallId = data?.toolCallId;
    const name = data?.name;
    if (!toolCallId || !name) return;
    const liveTeamChatMessages = mapToolTeamChatMessages(
      name,
      toolCallId,
      data.teamChatMessages,
    );
    if (liveTeamChatMessages.length === 0) return;
    for (const message of liveTeamChatMessages) {
      if (message.messageId) {
        provisionalTeamChatMessagesRef.current.set(message.messageId, message);
      }
    }
    setServerMessages((prev) => upsertTeamChatMessages(prev, liveTeamChatMessages));
  }, []);

  const clearAutoContinuationPending = useCallback((reason: string, logSessionKey?: string) => {
    const existing = autoContinuationPendingRef.current;
    if (!existing) return;
    autoContinuationPendingRef.current = null;
    if (autoContinuationTimerRef.current) {
      clearTimeout(autoContinuationTimerRef.current);
      autoContinuationTimerRef.current = null;
    }
    chatDebug.log("state", "auto-continuation-cleared", {
      sessionKey: logSessionKey ?? sessionKeyRef.current ?? undefined,
      runId: existing.sourceRunId,
      data: { reason, source: existing.source, kind: existing.kind },
    }, reason);
  }, []);

  const getActiveAutoContinuationPending = useCallback(() => {
    const pending = autoContinuationPendingRef.current;
    if (!pending) return null;
    if (Date.now() <= pending.expiresAt) return pending;
    clearAutoContinuationPending("expired");
    return null;
  }, [clearAutoContinuationPending]);

  const markAutoContinuationPending = useCallback((params: {
    source: AutoContinuationPendingState["source"];
    kind?: string;
    scheduledAt?: number;
    expiresAt?: number;
    sourceRunId?: string | null;
    sessionKey?: string;
  }) => {
    const now = Date.now();
    const expiresAt = Math.max(
      finiteNumber(params.expiresAt) ?? now + AUTO_CONTINUATION_PENDING_TIMEOUT_MS,
      now + 1_000,
    );
    const pending: AutoContinuationPendingState = {
      kind: params.kind?.trim() || "tools_load",
      source: params.source,
      ...(finiteNumber(params.scheduledAt) !== undefined ? { scheduledAt: params.scheduledAt } : {}),
      expiresAt,
      ...(params.sourceRunId ? { sourceRunId: params.sourceRunId } : {}),
    };
    autoContinuationPendingRef.current = pending;
    queuedSendGraceUntilRef.current = Math.max(queuedSendGraceUntilRef.current, expiresAt);
    if (autoContinuationTimerRef.current) clearTimeout(autoContinuationTimerRef.current);
    const timeoutMs = Math.max(1_000, expiresAt - now + 250);
    autoContinuationTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current) return;
      const active = getActiveAutoContinuationPending();
      if (active) return;
      autoContinuationTimerRef.current = null;
      if (!activeRunIdRef.current && isRunningRef.current) {
        chatDebug.log("state", "auto-continuation-timeout", {
          sessionKey: sessionKeyRef.current ?? undefined,
          runId: pending.sourceRunId,
          data: { source: pending.source, kind: pending.kind },
        }, "Clearing stalled auto-continuation state");
        noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, pending.sourceRunId);
        queuedSendGraceUntilRef.current = 0;
        setIsRunning(false);
        setStreamingMessage(null);
        resetStreamState();
      }
    }, timeoutMs);

    setCooldownWait(null);
    setIsRunning(true);
    setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
    chatDebug.log("state", "auto-continuation-pending", {
      sessionKey: params.sessionKey ?? sessionKeyRef.current ?? undefined,
      runId: pending.sourceRunId,
      data: { source: pending.source, kind: pending.kind, expiresAt },
    }, `${pending.kind} via ${pending.source}`);
  }, [getActiveAutoContinuationPending, resetStreamState, setIsRunning]);

  const clearRuntimeState = useCallback((reason: string, logSessionKey?: string, runId?: string | null) => {
    const key = logSessionKey ?? sessionKeyRef.current ?? undefined;
    chatDebug.log("state", "runtime-cleared", {
      sessionKey: key,
      runId: runId ?? activeRunIdRef.current ?? undefined,
      data: { reason },
    }, reason);

    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    queuedSendGraceUntilRef.current = 0;
    clearAutoContinuationPending(reason, key);
    noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, runId ?? activeRunIdRef.current);
    activeRunIdRef.current = null;
    setIsRunning(false);
    setStreamingMessage(null);
    resetStreamState();
  }, [clearAutoContinuationPending, resetStreamState, setIsRunning]);

  const applySessionActivitySnapshot = useCallback((
    activity: SessionActivityInfo,
    reason: string,
    logSessionKey?: string,
  ): boolean => {
    const key = logSessionKey ?? sessionKeyRef.current ?? undefined;
    setCooldownWait(activity.state === "waiting_for_reset" ? (activity.cooldownWait ?? null) : null);

    if (activity.state === "tool_continuation" && activity.active) {
      const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
      markAutoContinuationPending({
        source: "history",
        kind: pending.kind,
        scheduledAt: pending.scheduledAt,
        expiresAt: pending.expiresAt,
        sessionKey: key,
      });
      activeRunIdRef.current = null;
      setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
      chatDebug.log("state", "activity-tool-continuation", {
        sessionKey: key,
        data: { reason },
      }, reason);
      return true;
    }

    if (activity.active) {
      clearAutoContinuationPending(`activity-${activity.state}`, key);
      queuedSendGraceUntilRef.current = 0;
      if (activity.activeRunId) {
        activeRunIdRef.current = activity.activeRunId;
      }
      // No run tracked: this is a run of its own, and any overlay still up
      // is an ended run's, waiting for its end-of-run clear. Carrying it into
      // the new run would draw that finished reply again (T-614c41700827).
      const adoptingFresh = !isRunningRef.current;
      if (adoptingFresh) {
        streamGenRef.current += 1;
        resetStreamState();
      }
      setCooldownWait(null);
      setIsRunning(true);
      setReplyStuck(activity.stuck);
      // No empty reply for a compaction: its card says what is happening.
      if (
        activity.compacting !== true &&
        !isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, activity.activeRunId)
      ) {
        setStreamingMessage((prev) => (prev && !adoptingFresh) ? prev : {
          role: "assistant",
          content: [],
          createdAt: new Date(),
        });
      } else if (adoptingFresh) {
        // A compaction draws no reply of its own (the tab's own /compact sets
        // none either), but the ended run's overlay must still go.
        setStreamingMessage(null);
      }
      chatDebug.log("state", "activity-active", {
        sessionKey: key,
        runId: activity.activeRunId,
        data: { state: activity.state, reason },
      }, `${activity.state} via ${reason}`);
      return true;
    }

    if (isAuthoritativeInactiveActivity(activity)) {
      const hasLocalRuntimeState =
        isRunningRef.current ||
        Boolean(activeRunIdRef.current) ||
        Boolean(getActiveAutoContinuationPending());
      if (activity.state === "idle" && !hasLocalRuntimeState) {
        clearAutoContinuationPending(`activity-${activity.state}`, key);
        activeRunIdRef.current = null;
        return true;
      }
      clearRuntimeState(`activity-${activity.state}:${reason}`, key, activity.activeRunId);
      return true;
    }

    return false;
  }, [
    clearAutoContinuationPending,
    clearRuntimeState,
    getActiveAutoContinuationPending,
    markAutoContinuationPending,
    resetStreamState,
    setIsRunning,
    setReplyStuck,
  ]);

  // Cleanup on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
      if (autoContinuationTimerRef.current) clearTimeout(autoContinuationTimerRef.current);
      if (mutationReconcileTimerRef.current) clearTimeout(mutationReconcileTimerRef.current);
      scheduledMutationSyncRef.current = null;
      if (activityReconcileTimerRef.current) clearTimeout(activityReconcileTimerRef.current);
    };
  }, []);

  // Reset on-demand older pages when the session changes (they belong to the
  // previous session). The combined view falls back to serverMessages alone.
  useLayoutEffect(() => {
    earlyChatOpenClaimRef.current = null;
    setOlderMessages(NO_MESSAGES);
    navigationMessagesRef.current = NO_MESSAGES;
    setNavigationMessages(NO_MESSAGES);
    entryWindowFlightsRef.current.clear();
    entryWindowRequestSequenceRef.current += 1;
    setSessionModelFallback(null);
    setSessionRouteDecision(null);
    setSessionTemporaryFallback(null);
    setSessionRepinNotice(null);
    setSessionAccountBilling(NO_ACCOUNT_BILLING);
    pushedTranscriptMessagesRef.current.clear();
    liveToolFramesRef.current.clear();
    pushedTranscriptVersionRef.current = 0;
    provisionalTeamChatMessagesRef.current.clear();
    terminalTeamChatReconcileRef.current = false;
    historyFetchSequenceRef.current = 0;
    latestAppliedHistoryFetchRef.current = 0;
    historyCursorRef.current = null;
    pendingTranscriptSyncRef.current = null;
    targetedMessageSubscriptionSupportedRef.current = null;
    lastPushedTranscriptSeqRef.current = 0;
    scheduledMutationSyncRef.current = null;
    lastWatchdogActivityProbeAtRef.current = 0;
    loadingOlderRef.current = null;
    setReplyStuck(false);
    setCooldownWait(null);
    clearAutoContinuationPending("session-change", sessionKey ?? undefined);
    if (activityReconcileTimerRef.current) {
      clearTimeout(activityReconcileTimerRef.current);
      activityReconcileTimerRef.current = null;
    }
  }, [clearAutoContinuationPending, sessionKey, setReplyStuck]);

  useEffect(() => {
    clearLegacyBrowserChatQueues();
    syncOptimisticSends([]);
    const empty = emptyQueueSnapshot(sessionKey ?? "");
    composerQueueRef.current = empty;
    setComposerQueue(empty);
    setEditingQueuedId(null);
    queuedSendGraceUntilRef.current = 0;
  }, [sessionKey, setEditingQueuedId, syncOptimisticSends]);

  // -------------------------------------------------------------------------
  // Tier 2: Cursor-based transcript convergence
  // -------------------------------------------------------------------------

  const isSessionMarkedNotFound = useCallback((key: string | null | undefined): boolean => {
    return Boolean(key && sessionNotFoundKeyRef.current === key);
  }, []);

  const markSessionNotFound = useCallback((key: string) => {
    if (!key || sessionKeyRef.current !== key) return;
    if (sessionNotFoundKeyRef.current !== key) {
      sessionNotFoundKeyRef.current = key;
      chatDebug.log("fetch", "session-not-found", { sessionKey: key },
        "terminal No session response -- stopping history polling");
    }
    setSessionNotFoundState((previous) => (
      previous.sessionKey === key && previous.notFound
        ? previous
        : { sessionKey: key, notFound: true }
    ));
    setOlderHistoryPossible(key, false);
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (activityReconcileTimerRef.current) {
      clearTimeout(activityReconcileTimerRef.current);
      activityReconcileTimerRef.current = null;
    }
    if (mutationReconcileTimerRef.current) {
      clearTimeout(mutationReconcileTimerRef.current);
      mutationReconcileTimerRef.current = null;
    }
    if (settingsReReadTimerRef.current) {
      clearTimeout(settingsReReadTimerRef.current);
      settingsReReadTimerRef.current = null;
    }
    pendingTranscriptSyncRef.current = null;
    scheduledMutationSyncRef.current = null;
    storeTranscriptSeed(gateway, key, []);
  }, [gateway, setOlderHistoryPossible]);

  const schedulePollRef = useRef<(() => void) | null>(null);

  const clearSessionNotFound = useCallback((key: string | null | undefined) => {
    if (!key) return;
    const wasNotFound = sessionNotFoundKeyRef.current === key;
    if (wasNotFound) {
      sessionNotFoundKeyRef.current = null;
    }
    setSessionNotFoundState((previous) => (
      previous.sessionKey === key && previous.notFound
        ? { sessionKey: key, notFound: false }
        : previous
    ));
    if (wasNotFound && isMountedRef.current && sessionKeyRef.current === key && !pollTimerRef.current) {
      schedulePollRef.current?.();
    }
  }, []);

  const runFullTranscriptSync = useCallback(async (
    expectedKey?: string,
    expectedEpoch?: number,
    discardOlderPages = false,
    historyFetcher?: HistoryFetcher,
  ): Promise<RawChatMessage[] | null> => {
    const key = expectedKey ?? sessionKeyRef.current;
    const epoch = expectedEpoch ?? transcriptSyncEpochRef.current;
    if (
      !key ||
      isSessionMarkedNotFound(key) ||
      gateway.status !== "connected" ||
      sessionKeyRef.current !== key ||
      transcriptSyncEpochRef.current !== epoch
    ) return null;

    const fetchSequence = historyFetchSequenceRef.current + 1;
    historyFetchSequenceRef.current = fetchSequence;
    // Its place among the reads of the chat's settings, taken when it is sent.
    const settingsGeneration = ++sessionSettingsReadSeqRef.current;
    // Snapshot the generation counter before the async fetch so we can
    // detect if a new sendMessage() fired while we were waiting.
    const genBefore = streamGenRef.current;
    const pushedVersionBeforeFetch = pushedTranscriptVersionRef.current;
    const reconcileTerminalPreviews = terminalTeamChatReconcileRef.current;

    try {
      const result = await (historyFetcher ? historyFetcher() : fetchHistory(gateway, key));
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return null;

      // Rebuild attachment blocks from the persisted attachment manifest.
      const fetchedMsgs = await injectPersistedAttachments(result.messages, gateway);
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return null;
      // A new run can start while the recent page is in flight. The transcript
      // body and cursor are still useful, and the merge below preserves the
      // optimistic row plus any concurrent durable pushes. Only the activity
      // snapshot is stale: applying that could clear the new run.
      const runtimeStateStale = streamGenRef.current !== genBefore;
      if (runtimeStateStale) {
        chatDebug.log("fetch", "fetch-stale-gen", { sessionKey: key },
          `gen was ${genBefore}, now ${streamGenRef.current} -- applying transcript only`);
      }
      if (fetchSequence < latestAppliedHistoryFetchRef.current) {
        chatDebug.log("fetch", "fetch-stale-order", { sessionKey: key },
          `fetch ${fetchSequence} completed after ${latestAppliedHistoryFetchRef.current} -- skipping`);
        return null;
      }
      latestAppliedHistoryFetchRef.current = fetchSequence;
      const previousCursor = historyCursorRef.current;
      const structuralReset = Boolean(
        previousCursor &&
        (
          !result.cursor ||
          previousCursor.sessionId !== result.cursor.sessionId ||
          previousCursor.lineage !== result.cursor.lineage ||
          result.cursor.latestSeq < previousCursor.latestSeq ||
          (
            previousCursor.lineage === null &&
            result.cursor.lineage === null &&
            previousCursor.rev !== result.cursor.rev &&
            result.cursor.latestSeq <= previousCursor.latestSeq
          )
        )
      );
      historyCursorRef.current = result.cursor;
      // The places the stopped replies were kept at mean nothing in a rewritten transcript.
      if (structuralReset) forgetStopped();
      if ((structuralReset || discardOlderPages) && olderMessagesRef.current.length > 0) {
        // Older pages either belong to the previous transcript lineage or no
        // longer touch the bounded recent window after an oversized delta.
        // Keeping them would reintroduce rewritten rows or strand an unloaded
        // gap that loadOlder could no longer reach.
        olderMessagesRef.current = NO_MESSAGES;
        setOlderMessages(NO_MESSAGES);
      }
      if ((structuralReset || discardOlderPages) && navigationMessagesRef.current.length > 0) {
        navigationMessagesRef.current = NO_MESSAGES;
        setNavigationMessages(NO_MESSAGES);
      }
      if (result.cursor) {
        lastPushedTranscriptSeqRef.current =
          pushedTranscriptVersionRef.current === pushedVersionBeforeFetch
            ? result.cursor.latestSeq
            : Math.max(lastPushedTranscriptSeqRef.current, result.cursor.latestSeq);
      }

      // A session.message push can race an older history request. Retain typed
      // rows that the in-flight response has not caught up with yet; once the
      // authoritative page contains the same id/seq, retire the pushed copy.
      for (const [id, pushed] of pushedTranscriptMessagesRef.current) {
        const pushedSeq = maxTranscriptSeq(pushed.message);
        const responseCoversPush = Boolean(
          result.cursor && pushedSeq != null && result.cursor.latestSeq >= pushedSeq,
        );
        if (
          fetchedMsgs.some((message) => sameTranscriptMessage(message, pushed.message)) ||
          (
            pushed.version <= pushedVersionBeforeFetch &&
            (structuralReset || responseCoversPush)
          )
        ) {
          pushedTranscriptMessagesRef.current.delete(id);
        }
      }
      for (const [id, provisional] of provisionalTeamChatMessagesRef.current) {
        if (
          fetchedMsgs.some(
            (message) =>
              sameTeamChatMessage(message, provisional) ||
              collidingTeamChatId(message, provisional),
          )
        ) {
          provisionalTeamChatMessagesRef.current.delete(id);
        }
      }
      if (reconcileTerminalPreviews) {
        provisionalTeamChatMessagesRef.current.clear();
        terminalTeamChatReconcileRef.current = false;
      }
      const reachedStart = result.sessionPending === true || result.atHistoryStart === true;
      setOlderHistoryPossible(key, !reachedStart);
      const merged = upsertTeamChatMessages(
        upsertTranscriptMessages(
          fetchedMsgs,
          [...pushedTranscriptMessagesRef.current.values()].map((entry) => entry.message),
        ),
        [...provisionalTeamChatMessagesRef.current.values()],
      );
      const msgs = coverIfAtStart(key, fetchedMsgs, merged);
      settleTimelinePreviewAnchors(
        fetchedMsgs,
        Math.max(
          result.cursor?.latestSeq ?? 0,
          maxTranscriptSeqAcross(fetchedMsgs),
        ),
      );
      if (result.composerQueue) {
        applyServerQueueSnapshot(result.composerQueue);
      }
      acknowledgePendingSendsFromMessages(msgs, "full-sync");

      // Clear force flag if set (e.g. after seeding from SessionContext).
      if (forceNextFetchRef.current) forceNextFetchRef.current = false;

      // Canonical history contains server rows only. Normal idle-send previews
      // are rendered separately from the durable browser outbox.
      setServerMessages((prev) => {
        // A matching server revision proves the transcript body is unchanged.
        // When rev moved, replace equal ids too: rewrites can edit content in
        // place without changing message identity.
        const sameRevision = Boolean(
          previousCursor?.rev &&
          result.cursor?.rev &&
          previousCursor.sessionId === result.cursor.sessionId &&
          previousCursor.rev === result.cursor.rev,
        );
        // An empty page onto an empty list needs no revision proof: there is
        // no content for a rewrite to have edited in place, so keeping `prev`
        // cannot hide one -- and a fresh `[]` here re-merged the transcript
        // and re-converted the thread on every open of an empty chat.
        if (
          (sameRevision || msgs.length === 0) &&
          msgs.length === prev.length &&
          msgs.every((m, i) => m.messageId === prev[i]?.messageId)
        ) {
          return prev;
        }
        chatDebug.log("fetch", "fetch-merged", { sessionKey: key },
          `server=${msgs.length} (was ${prev.length})`);
        lastMsgCountRef.current = msgs.length;
        return msgs;
      });

      if (runtimeStateStale) {
        // The page may predate a run that started while it was loading. Keep
        // the history/cursor repair, but leave model and lifecycle state to the
        // newer WebSocket event or the next activity snapshot.
        pollBackoffRef.current = pollInterval;
        return msgs;
      }

      // Update session-level model override from server, unless a settings
      // read sent after this one has already applied, or this read
      // could not say what the settings are (see `settingsUnknown`) and the
      // settings on screen are this chat's own. Only real settings move the
      // bar: placeholders leave it, so an older read with the real ones that
      // lands after them still applies.
      const settingsCurrent = settingsGeneration > lastAppliedSettingsGenRef.current;
      if (settingsCurrent && (!result.settingsUnknown || settingsKeyRef.current !== key)) {
        if (!result.settingsUnknown) lastAppliedSettingsGenRef.current = settingsGeneration;
        if (settingsReReadTimerRef.current) clearTimeout(settingsReReadTimerRef.current);
        settingsReReadTimerRef.current = null;
        settingsKeyRef.current = result.settingsUnknown ? null : key;
        setSessionSettingsKey(result.settingsUnknown || result.damagedChat ? null : key);
        setModelOverride(result.modelOverride);
        setModelInitiatedBy(result.modelInitiatedBy);
        setModelChosenBy(result.modelChosenBy);
        setSessionThinkingLevel(result.thinkingLevel);
        setSessionThinkingLevelIsOverride(result.thinkingLevelIsOverride);
        setSessionThinkingLevelSource(result.thinkingLevelSource);
        setSessionRouteThinking(result.routeThinking);
        setSessionFastMode(result.fastMode);
        setA2aRepliesAllowedUntil(result.a2aRepliesAllowedUntil);
        setSessionModelFallback(result.modelFallback);
        setSessionRouteDecision((current) =>
          sameRouteDecision(current, result.routeDecision ?? null)
            ? current
            : (result.routeDecision ?? null),
        );
        setSessionTemporaryFallback((current) =>
          sameTemporaryFallback(current, result.temporaryFallback ?? null)
            ? current
            : (result.temporaryFallback ?? null),
        );
        setSessionRepinNotice((current) =>
          sameRepinNotice(current, result.repinNotice ?? null)
            ? current
            : (result.repinNotice ?? null),
        );
        setSessionAccountBilling((current) => sameAccountBilling(current, result.accountBilling) ? current : result.accountBilling);
      }
      if (settingsCurrent && result.damagedChat !== undefined) noteDamagedChat(key, result.damagedChat);
      if (settingsCurrent && result.settingsUnknown) {
        // Read them once more shortly, so the picker shows the server's value
        // (an un-pin made meanwhile included). One re-read, not a loop: the
        // settings refresh never schedules another, and a read that applies
        // the settings first cancels it.
        if (settingsReReadTimerRef.current) clearTimeout(settingsReReadTimerRef.current);
        settingsReReadTimerRef.current = setTimeout(() => {
          settingsReReadTimerRef.current = null;
          void refreshSessionSettingsRef.current?.(key);
        }, SETTINGS_REREAD_DELAY_MS);
      }

      // --- Server-authoritative activity detection ---
      // New runtimes return `sessionActivity`, a single resolved state for the
      // session. Older runtimes still expose the legacy fields below.
      const activity = result.sessionActivity;
      // Don't re-adopt a "running" status if we just cleared isRunning
      // from a lifecycle:end event -- the server may not have cleaned up
      // its abort controller yet (race condition).
      // A page opened MID-compaction never received the start frame, so the
      // server's in-flight flag is the only way it can know. Adopting here is
      // what stops a freshly loaded tab showing a frozen-looking chat until
      // the compaction ends.
      // The reading starts the live record, never ends it: an activity snapshot can be older than a start frame this
      // client already processed, and clearing on that stale false would blank the indicator for the rest of the
      // compaction. The record ends itself (its end event, two quiet readings of the activity in a row, its entries,
      // its cap), which is how a tab opened during a compaction no run was in lets go of Stop. It is named by the
      // episode the activity says it is (`compactionEpisodeId`), so the card is the one its entries draw.
      if (activity?.compacting === true) {
        liveCompactionSeen(activity.compactionEpisodeId);
      }
      const recentlyClearedRun = Date.now() - lastRunClearedAtRef.current < 5000;
      const serverRunning = activity ? activity.active : result.status === "running";
      const serverQueuedRunning = activity?.state === "queued" || result.queuedRunPending === true;
      const historyAutoContinuationPending = deriveAutoContinuationPendingFromHistory(msgs);
      const historyCompletedWithAssistantText = historyEndsWithAssistantText(msgs);
      let historyRecoveredContinuation = false;
      if (activity) {
        const suppressStaleHistoryRunning = classifyPostEndActivity(activity, {
          isRunning: isRunningRef.current,
          runClearedAt: lastRunClearedAtRef.current,
          clearedRun: lastClearedRunRef.current,
          sessionKey: key,
          now: Date.now(),
        }) !== "apply";
        if (suppressStaleHistoryRunning) {
          chatDebug.log("state", "history-active-suppressed", {
            sessionKey: key,
            runId: activity.activeRunId,
            data: { state: activity.state },
          }, "Ignoring stale post-end activity");
        } else {
          applySessionActivitySnapshot(activity, "history", key);
        }
      } else if (serverRunning) {
        clearAutoContinuationPending("history-running", key);
        queuedSendGraceUntilRef.current = 0;
      } else if (result.autoContinuationPending) {
        markAutoContinuationPending({
          source: "history",
          kind: result.autoContinuationPending.kind,
          scheduledAt: result.autoContinuationPending.scheduledAt,
          expiresAt: result.autoContinuationPending.expiresAt,
          sessionKey: key,
        });
      } else if (historyAutoContinuationPending) {
        markAutoContinuationPending({
          source: "history",
          kind: historyAutoContinuationPending.kind,
          scheduledAt: historyAutoContinuationPending.scheduledAt,
          expiresAt: historyAutoContinuationPending.expiresAt,
          sessionKey: key,
        });
      } else if (getActiveAutoContinuationPending()) {
        historyRecoveredContinuation =
          result.status === "failed" || historyShowsAutoContinuationProgress(msgs);
        if (historyRecoveredContinuation) {
          clearAutoContinuationPending("history-continuation-recovered", key);
          queuedSendGraceUntilRef.current = 0;
        }
      }

      if (
        serverRunning &&
        !isRunningRef.current &&
        (!recentlyClearedRun || serverQueuedRunning)
      ) {
        // Server says a run is active but we didn't know -- adopt it.
        // This handles returning to a mid-run session or tab refocus.
        const runId = activity?.activeRunId ?? result.activeRunId;
        chatDebug.log("state", "fetch-detected-running", { sessionKey: key, runId: runId ?? undefined },
          `Server reports running, adopting`);
        if (runId) {
          activeRunIdRef.current = runId;
        }
        streamGenRef.current += 1;
        setCooldownWait(null);
        setIsRunning(true);
        // Inject an empty streaming message so assistant-ui has an
        // in-progress message to render the thinking equalizer on.
        // Without this, isRunning=true but no message shows the animation.
        // Not for a compaction: the card says what is happening, and an empty
        // reply beside it is the "working" the chat must not show for one.
        if (
          activity?.compacting !== true &&
          !isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, runId)
        ) {
          setStreamingMessage({
            role: "assistant",
            content: [],
            createdAt: new Date(),
          });
        }
      } else if (!serverRunning && isRunningRef.current) {
        // Server says no run is active but we think one is -- the run
        // ended without us receiving lifecycle:end (WS disconnect, etc.).
        // Only clear after a brief silence to avoid racing with events
        // that are in-flight from the same run.
        const wsSilent = Date.now() - lastWsEventRef.current > 3000;
        const withinQueuedSendGrace = Date.now() < queuedSendGraceUntilRef.current;
        const continuationPending = Boolean(getActiveAutoContinuationPending());
        const authoritativeInactive = Boolean(activity && !activity.active);
        const forceClearInactive =
          activity?.state === "waiting_for_user" ||
          activity?.state === "waiting_for_reset" ||
          activity?.state === "failed" ||
          activity?.state === "stopped";
        if (
          (
            authoritativeInactive ||
            wsSilent ||
            historyRecoveredContinuation ||
            historyCompletedWithAssistantText
          ) &&
          (!withinQueuedSendGrace || forceClearInactive) &&
          !continuationPending
        ) {
          chatDebug.log("state", "fetch-detected-idle", { sessionKey: key },
            `Server reports idle, clearing isRunning (was runId=${activeRunIdRef.current?.slice(-6) ?? "none"})`);
          noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, activeRunIdRef.current);
          activeRunIdRef.current = null;
          setIsRunning(false);
          setStreamingMessage(null);
          resetStreamState();
        }
      }

      // Reset backoff on success
      pollBackoffRef.current = pollInterval;
      return msgs;
    } catch (error) {
      if (error instanceof HistorySessionNotFoundError) {
        markSessionNotFound(key);
        return null;
      }
      // Back off on failure
      pollBackoffRef.current = Math.min(pollBackoffRef.current * 2, POLL_BACKOFF_MAX);
      return null;
    }
  }, [
    acknowledgePendingSendsFromMessages,
    applyServerQueueSnapshot,
    coverIfAtStart,
    forgetStopped,
    gateway,
    isSessionMarkedNotFound,
    markSessionNotFound,
    setOlderHistoryPossible,
    pollInterval,
    applySessionActivitySnapshot,
    clearAutoContinuationPending,
    getActiveAutoContinuationPending,
    markAutoContinuationPending,
    resetStreamState,
    settleTimelinePreviewAnchors,
    setIsRunning,
    liveCompactionSeen,
    noteDamagedChat,
  ]);

  const runDeltaTranscriptSync = useCallback(async (
    expectedKey?: string,
    expectedEpoch?: number,
  ): Promise<RawChatMessage[] | null> => {
    const key = expectedKey ?? sessionKeyRef.current;
    const epoch = expectedEpoch ?? transcriptSyncEpochRef.current;
    if (
      !key ||
      isSessionMarkedNotFound(key) ||
      gateway.status !== "connected" ||
      sessionKeyRef.current !== key ||
      transcriptSyncEpochRef.current !== epoch
    ) return null;
    const cursor = historyCursorRef.current;
    // Old runtimes have no raw cursor. Live appends are already delivered as
    // session.message; wait until the terminal/idle seam before paying for the
    // compatibility reset.
    if (!cursor) {
      return isRunningRef.current ? serverMessagesRef.current : runFullTranscriptSync(key, epoch);
    }

    const genBefore = streamGenRef.current;
    const pushedVersionBeforeFetch = pushedTranscriptVersionRef.current;
    try {
      const delta = await fetchTranscriptDelta(gateway, key, cursor);
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return null;
      if (streamGenRef.current !== genBefore) {
        chatDebug.log("fetch", "delta-stale-gen", { sessionKey: key },
          `gen was ${genBefore}, now ${streamGenRef.current} -- skipping`);
        return null;
      }
      if (delta.mode === "session_not_found") {
        // Damaged while it was open, the chat reads as gone here. Its rows stay on screen, under the card.
        const activity = await gateway.request("chat.activity", { sessionKey: key });
        if (sessionKeyRef.current !== key || transcriptSyncEpochRef.current !== epoch) return null;
        const damaged = activity.ok ? readDamagedChat(activity.payload) : null;
        if (damaged) {
          noteDamagedChat(key, damaged);
          return serverMessagesRef.current;
        }
        markSessionNotFound(key);
        return null;
      }
      if (delta.mode === "unsupported") {
        if (isRunningRef.current || gatewayAdvertisesHistoryPager(gateway)) {
          return serverMessagesRef.current;
        }
        return runFullTranscriptSync(key, epoch);
      }
      if (delta.mode === "reset") {
        chatDebug.log("fetch", "delta-reset", { sessionKey: key, data: { reason: delta.reason } }, delta.reason);
        return runFullTranscriptSync(key, epoch, delta.reason === "delta-too-large");
      }

      if (delta.mode === "noop" || delta.messages.length === 0) {
        historyCursorRef.current = delta.cursor;
        lastPushedTranscriptSeqRef.current = Math.max(
          lastPushedTranscriptSeqRef.current,
          delta.cursor.latestSeq,
        );
        chatDebug.log("perf", "delta:noop", { sessionKey: key, data: { rev: delta.cursor.rev } },
          `seq=${delta.cursor.latestSeq}`);
        return serverMessagesRef.current;
      }

      const withAttachments = await injectPersistedAttachments(delta.messages, gateway);
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return null;
      if (streamGenRef.current !== genBefore) return null;

      acknowledgePendingSendsFromMessages(withAttachments, "delta-sync");

      historyCursorRef.current = delta.cursor;
      lastPushedTranscriptSeqRef.current = Math.max(
        lastPushedTranscriptSeqRef.current,
        delta.cursor.latestSeq,
      );
      for (const message of withAttachments) {
        if (!message.messageId) continue;
        const pushed = pushedTranscriptMessagesRef.current.get(message.messageId);
        if (!pushed || pushed.version <= pushedVersionBeforeFetch) {
          pushedTranscriptMessagesRef.current.delete(message.messageId);
        }
        for (const [id, provisional] of provisionalTeamChatMessagesRef.current) {
          if (
            sameTranscriptMessage(message, provisional) ||
            sameTeamChatMessage(message, provisional) ||
            collidingTeamChatId(message, provisional)
          ) {
            provisionalTeamChatMessagesRef.current.delete(id);
          }
        }
      }

      const mergedDelta = mergeTranscriptDelta(serverMessagesRef.current, withAttachments);
      const concurrentPushes = [...pushedTranscriptMessagesRef.current.values()]
        .filter((entry) => entry.version > pushedVersionBeforeFetch)
        .map((entry) => entry.message);
      const next = coverIfAtStart(key, serverMessagesRef.current, mergeTranscriptDelta(mergedDelta, concurrentPushes));
      serverMessagesRef.current = next;
      lastMsgCountRef.current = next.length;
      setServerMessages(next);
      chatDebug.log("fetch", "delta-applied", {
        sessionKey: key,
        data: { added: withAttachments.length, latestSeq: delta.cursor.latestSeq },
      }, `${withAttachments.length} rows -> seq ${delta.cursor.latestSeq}`);
      return next;
    } catch {
      if (
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return null;
      if (isRunningRef.current || gatewayAdvertisesHistoryPager(gateway)) {
        return serverMessagesRef.current;
      }
      return runFullTranscriptSync(key, epoch);
    }
  }, [acknowledgePendingSendsFromMessages, coverIfAtStart, gateway, isSessionMarkedNotFound, markSessionNotFound, noteDamagedChat, runFullTranscriptSync]);

  /** One per-session transcript coordinator. Triggers promote delta -> reset,
   * and every trigger queued before the flight settles is drained serially.
   * Callers therefore never observe completion before their requested repair,
   * while the single flight prevents concurrent copies of the same window. */
  const requestTranscriptSync = useCallback((
    mode: TranscriptSyncMode,
    reason: string,
    historyFetcher?: HistoryFetcher,
  ): Promise<RawChatMessage[] | null> => {
    const sessionKey = sessionKeyRef.current;
    const epoch = transcriptSyncEpochRef.current;
    if (!sessionKey || isSessionMarkedNotFound(sessionKey)) return Promise.resolve(null);
    const pending = pendingTranscriptSyncRef.current;
    if (pending && pending.epoch === epoch && pending.sessionKey === sessionKey) {
      if (mode === "reset") pending.mode = "reset";
      if (mode === "reset" && historyFetcher && !pending.historyFetcher) {
        pending.historyFetcher = historyFetcher;
      }
      pending.reasons.add(reason);
    } else {
      pendingTranscriptSyncRef.current = {
        epoch,
        sessionKey,
        mode,
        reasons: new Set([reason]),
        ...(mode === "reset" && historyFetcher ? { historyFetcher } : {}),
      };
    }
    const activeFlight = transcriptSyncInFlightRef.current;
    if (
      activeFlight &&
      activeFlight.epoch === epoch &&
      activeFlight.sessionKey === sessionKey
    ) return activeFlight.promise;

    const promise = (async () => {
      let latest: RawChatMessage[] | null = null;
      try {
        while (
          sessionKeyRef.current === sessionKey &&
          transcriptSyncEpochRef.current === epoch
        ) {
          const job = pendingTranscriptSyncRef.current;
          if (!job || job.epoch !== epoch || job.sessionKey !== sessionKey) break;
          pendingTranscriptSyncRef.current = null;
          chatDebug.log("fetch", "sync-drain", {
            sessionKey,
            data: { mode: job.mode, reasons: [...job.reasons] },
          }, `${job.mode}: ${[...job.reasons].join(", ")}`);
          latest = job.mode === "reset"
            ? await runFullTranscriptSync(sessionKey, epoch, false, job.historyFetcher)
            : await runDeltaTranscriptSync(sessionKey, epoch);
        }
        return latest;
      } finally {
        if (transcriptSyncInFlightRef.current?.promise === promise) {
          transcriptSyncInFlightRef.current = null;
        }
        const trailing = pendingTranscriptSyncRef.current;
        if (
          trailing &&
          trailing.epoch === epoch &&
          trailing.sessionKey === sessionKey &&
          sessionKeyRef.current === sessionKey &&
          transcriptSyncEpochRef.current === epoch
        ) {
          queueMicrotask(() => {
            if (
              sessionKeyRef.current !== sessionKey ||
              transcriptSyncEpochRef.current !== epoch ||
              transcriptSyncInFlightRef.current
            ) return;
            void requestTranscriptSyncRef.current?.(trailing.mode, "coordinator-trailing");
          });
        }
      }
    })();
    transcriptSyncInFlightRef.current = { epoch, sessionKey, promise };
    return promise;
  }, [isSessionMarkedNotFound, runDeltaTranscriptSync, runFullTranscriptSync]);
  requestTranscriptSyncRef.current = requestTranscriptSync;

  const doFetch = useCallback(
    (historyFetcher?: HistoryFetcher) =>
      requestTranscriptSync("reset", "full-reconcile", historyFetcher),
    [requestTranscriptSync],
  );

  const syncTranscriptDelta = useCallback(
    (reason: string) => requestTranscriptSync("delta", reason),
    [requestTranscriptSync],
  );

  const refreshServerQueue = useCallback(async (reason: string) => {
    const key = sessionKeyRef.current;
    if (!key || isSessionMarkedNotFound(key) || gateway.status !== "connected") return;
    try {
      const res = await gateway.request("chat.queue.list", { sessionKey: key });
      if (!isMountedRef.current || sessionKeyRef.current !== key || !res.ok) return;
      const snapshot = normalizeQueueSnapshot(res.payload, key);
      if (snapshot) {
        applyServerQueueSnapshot(snapshot);
        chatDebug.log("state", "server-queue-refreshed", {
          sessionKey: key,
          data: { reason, revision: snapshot.revision, count: snapshot.items.length, paused: snapshot.paused },
        }, `${snapshot.items.length} queued (rev=${snapshot.revision})`);
      }
    } catch {
      // Best-effort refresh; next open, reconnect or push reconciles.
    }
  }, [applyServerQueueSnapshot, gateway, isSessionMarkedNotFound]);

  const ensureTargetedMessageSubscription = useCallback(async (key: string) => {
    let supported = false;
    try {
      const result = await subscribeToMessages(gateway, key, itemWindow);
      const payload = result.payload as { subscribed?: unknown } | undefined;
      supported = result.ok && payload?.subscribed !== false;
    } catch {
      supported = false;
    }
    if (isMountedRef.current && sessionKeyRef.current === key) {
      targetedMessageSubscriptionSupportedRef.current = supported;
    }
    return supported;
  }, [gateway, itemWindow]);

  const reconcileSessionActivity = useCallback(async (
    reason: string,
    syncTranscriptWhenActive = false,
    syncTranscriptOnFailure = true,
  ) => {
    const key = sessionKeyRef.current;
    if (!key || isSessionMarkedNotFound(key) || gateway.status !== "connected") return;
    const epoch = transcriptSyncEpochRef.current;
    // Snapshot the run generation before the async fetch. If a new send fires
    // while this reconcile is in flight, the snapshot we are about to apply is
    // stale and must not clobber the fresh optimistic run state (mirrors the
    // stale-gen guard in doFetch). Without this, a reconcile started just before
    // a send could apply the previous turn's "stopped" over the new run.
    const genBefore = streamGenRef.current;
    try {
      const read: { accountBilling?: SessionAccountBilling[] } = {};
      const activity = await fetchSessionActivity(gateway, key, read);
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return;
      // How the chat's accounts bill is the server's fact as of this read, whatever the run state: a turn that ended
      // on another account says so on the chip now (T-cbf778d4a8f4).
      const accountBilling = read.accountBilling;
      if (accountBilling) {
        setSessionAccountBilling((current) => sameAccountBilling(current, accountBilling) ? current : accountBilling);
      }
      if (streamGenRef.current !== genBefore) {
        chatDebug.log("state", "activity-reconcile-stale-gen", { sessionKey: key, data: { reason } },
          `gen was ${genBefore}, now ${streamGenRef.current} -- skipping`);
        return;
      }
      if (!activity) {
        if (syncTranscriptOnFailure) {
          await syncTranscriptDelta(`${reason}-activity-unavailable`);
        }
        return;
      }

      chatDebug.log("state", "activity-reconcile", {
        sessionKey: key,
        runId: activity.activeRunId,
        data: { reason, state: activity.state, active: activity.active },
      }, `${activity.state} via ${reason}`);

      // The run-end probe can read the run it follows as still active. Applying
      // that revived the ended run and stopped its re-fetch from clearing the
      // streamed reply (T-614c41700827); the history path has the same guard.
      // A reading that names another run is applied at once.
      const postEnd = classifyPostEndActivity(activity, {
        isRunning: isRunningRef.current,
        runClearedAt: lastRunClearedAtRef.current,
        clearedRun: lastClearedRunRef.current,
        sessionKey: key,
        now: Date.now(),
      });
      if (postEnd !== "apply") {
        chatDebug.log("state", "activity-active-suppressed", {
          sessionKey: key,
          runId: activity.activeRunId,
          data: { reason, state: activity.state, postEnd },
        }, "Ignoring stale post-end activity");
        // With no run identity to go on, read once more when the window
        // closes, so a run that really did start meanwhile (its start frame
        // missed) is still adopted. The recheck keeps the caller's catch-up.
        if (postEnd === "ambiguous" && !activityReconcileTimerRef.current) {
          const recheckInMs = Math.max(0, lastRunClearedAtRef.current + STALE_POST_END_ACTIVITY_MS - Date.now()) + 250;
          activityReconcileTimerRef.current = setTimeout(() => {
            activityReconcileTimerRef.current = null;
            void reconcileSessionActivityRef.current?.(`${reason}-post-end-recheck`, syncTranscriptWhenActive);
          }, recheckInMs);
        }
        // Only the reading is ignored: a caller that asked for catch-up
        // (a reconnect, a tab coming back) still gets its transcript repair.
        if (syncTranscriptWhenActive) {
          await syncTranscriptDelta(`${reason}-post-end-gap-check`);
        }
        return;
      }

      applySessionActivitySnapshot(
        activity,
        reason,
        key,
      );
      // A healthy active snapshot is the whole answer to a watchdog probe.
      // Pull the transcript only at an inactive/terminal seam; live durable
      // appends arrive through session.message meanwhile.
      if (!activity.active || syncTranscriptWhenActive) {
        await syncTranscriptDelta(
          activity.active ? `${reason}-active-gap-check` : `${reason}-inactive`,
        );
      }
    } catch {
      if (
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return;
      if (syncTranscriptOnFailure) {
        await syncTranscriptDelta(`${reason}-error`);
      }
    }
  }, [applySessionActivitySnapshot, gateway, isSessionMarkedNotFound, syncTranscriptDelta]);
  reconcileSessionActivityRef.current = reconcileSessionActivity;

  const scheduleActivityReconcile = useCallback((delayMs: number, reason: string) => {
    if (activityReconcileTimerRef.current) clearTimeout(activityReconcileTimerRef.current);
    activityReconcileTimerRef.current = setTimeout(() => {
      activityReconcileTimerRef.current = null;
      void reconcileSessionActivity(reason);
    }, delayMs);
  }, [reconcileSessionActivity]);

  // --- Cursor heartbeat (the inert backstop) ---
  // The same conditional delta path repairs a dropped push, reconnect gap or
  // hidden-tab interval. An unchanged cursor is metadata-only; append-only work
  // returns new rows; a server-declared rewrite promotes to one bounded reset.
  const heartbeat = useCallback(async () => {
    if (isSessionMarkedNotFound(sessionKeyRef.current)) return;
    await syncTranscriptDelta("heartbeat");
  }, [isSessionMarkedNotFound, syncTranscriptDelta]);

  const schedulePoll = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (!sessionKeyRef.current || isSessionMarkedNotFound(sessionKeyRef.current)) return;
    pollTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current || isSessionMarkedNotFound(sessionKeyRef.current)) return;
      void heartbeat().then(() => {
        if (isMountedRef.current && !isSessionMarkedNotFound(sessionKeyRef.current)) schedulePoll();
      });
    }, pollBackoffRef.current);
  }, [heartbeat, isSessionMarkedNotFound]);
  schedulePollRef.current = schedulePoll;

  // Start/stop polling when sessionKey changes
  useEffect(() => {
    if (!sessionKey) {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      return;
    }

    // useChatSync is the single authoritative loader (chat.history + WS + poll).
    // `serverMessages` is already seeded at mount (the useState initializer)
    // from `initialMessages` or the revisit transcript cache for an instant
    // paint; this effect just runs the one authoritative fetch + starts the
    // poll loop.
    //
    // Crucially we DON'T re-apply `initialMessages` when it changes: a deep-link
    // mounts with no seed (continueSession resolves later), so re-applying that
    // late seed would clobber the data this fetch already loaded -- and the seed
    // is lossier (it drops toolResult rows) so it churns the count (e.g. 4→3→4).
    // The seed lost the race; ignore it. `initialMessages` is therefore NOT a
    // dependency of this effect.
    if (serverMessagesRef.current.length > 0) lastMsgCountRef.current = serverMessagesRef.current.length;
    const key = sessionKey;
    const earlyOpen = earlyChatOpenClaimRef.current?.sessionKey === key
      ? earlyChatOpenClaimRef.current
      : null;
    let cancelled = false;
    void (async () => {
      let openedAtomically = false;
      let pendingSnapshot = false;
      let hydratedComposerQueue = false;
      if (
        !itemWindow &&
        (earlyOpen || gateway.features?.methods.includes("sessions.messages.open") === true)
      ) {
        let atomicSnapshotReceived = false;
        const openedMessages = await doFetch(async () => {
          const result = await fetchOpenedHistory(gateway, key, earlyOpen);
          atomicSnapshotReceived = true;
          pendingSnapshot = result.sessionPending === true;
          hydratedComposerQueue = Boolean(result.composerQueue);
          return result;
        });
        if (cancelled || !isMountedRef.current || sessionKeyRef.current !== key) return;
        openedAtomically = atomicSnapshotReceived && openedMessages !== null;
        if (openedAtomically) {
          targetedMessageSubscriptionSupportedRef.current = true;
          if (earlyOpen?.bufferGap) {
            await syncTranscriptDelta("early-open-buffer-gap");
          }
        }
      }

      if (!openedAtomically && !isSessionMarkedNotFound(key)) {
        // The path of an item's window, and the compatibility path for older
        // runtimes or a malformed/failed atomic response. The cursor delta closes the subscription setup gap.
        await Promise.all([
          ensureTargetedMessageSubscription(key),
          doFetch(),
        ]);
        if (cancelled || !isMountedRef.current || sessionKeyRef.current !== key) return;
        if (!isSessionMarkedNotFound(key)) {
          await syncTranscriptDelta("initial-message-subscribe-catch-up");
        }
      }
      if (cancelled || !isMountedRef.current || sessionKeyRef.current !== key) return;
      if (!hydratedComposerQueue && !isSessionMarkedNotFound(key)) {
        await refreshServerQueue("initial-load");
      }
      if (cancelled || !isMountedRef.current || sessionKeyRef.current !== key) return;
      setInitialHistoryState((previous) => (
        previous.sessionKey === key && previous.ready
          ? previous
          : { sessionKey: key, ready: true }
      ));
      setIsLoadingHistory(false);
      if (!isSessionMarkedNotFound(key)) {
        schedulePoll();
      }

      // The open answered "no readable transcript yet": a brand-new chat
      // reloaded during its first turn, before that turn's rows had flushed.
      // The empty snapshot is legitimate but temporary, and nothing else would
      // fetch those rows until the turn ends -- the live subscription only
      // carries rows written from now on (the user's own row was written
      // before this tab subscribed), and delta sync deliberately no-ops while
      // the cursor is null and a run is active. The tab would sit blank, with
      // its outbox row unreconciled, for the whole turn.
      //
      // Arm a ONE-SHOT recovery instead of guessing at a delay. Measured: the
      // transcript is still unreadable 3s in, because it becomes readable when
      // the turn first FLUSHES, not after any fixed interval -- which is why
      // waiting "until the first tool call appears" works by hand. The first
      // pushed row is exactly that evidence, so the push handler spends the
      // flag on one reset sync. Event-driven, so no timer, no polling, and no
      // loop: the flag is cleared before the fetch is issued.
      if (pendingSnapshot) pendingOpenRecoveryRef.current = true;
    })();

    return () => {
      cancelled = true;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [
    sessionKey,
    schedulePoll,
    doFetch,
    ensureTargetedMessageSubscription,
    gateway,
    isSessionMarkedNotFound,
    itemWindow,
    refreshServerQueue,
    syncTranscriptDelta,
  ]);

  // On close, cache the tail this chat last rendered so an immediate revisit
  // paints it in the same frame (readTranscriptSeed above). Store only mounts
  // that showed something fresher than their own seed, or a flick-through
  // would re-store the seed and keep its slot (and a fresh timestamp) far
  // beyond the cache's TTL. Fresh means the authoritative open settled OR live
  // rows were pushed -- a just-started chat's open can fail outright (the
  // session is not in the store yet mid-first-run) while its entire transcript
  // arrives as pushes, and pushes never come from a seed.
  //
  // Fold pushed rows in the way the full sync does: that same started chat
  // opens against an empty history page, so `serverMessages` alone can still
  // be empty at close -- which would delete the entry and cost the revisit its
  // seed.
  useEffect(() => {
    if (!sessionKey) return;
    const key = sessionKey;
    return () => {
      const settled = initialHistoryStateRef.current;
      const openSettled = settled.sessionKey === key && settled.ready;
      if (sessionNotFoundKeyRef.current === key) {
        storeTranscriptSeed(gateway, key, []);
        return;
      }
      if (openSettled || pushedTranscriptMessagesRef.current.size > 0) {
        const tail = coverIfAtStart(
          key,
          serverMessagesRef.current,
          upsertTranscriptMessages(
            serverMessagesRef.current,
            [...pushedTranscriptMessagesRef.current.values()].map((entry) => entry.message),
          ),
        );
        storeTranscriptSeed(gateway, key, tail);
      }
    };
  }, [sessionKey, gateway, coverIfAtStart]);

  // Visibility-aware polling: pause when tab is hidden
  useEffect(() => {
    const handler = () => {
      if (document.hidden) {
        if (pollTimerRef.current) {
          clearTimeout(pollTimerRef.current);
          pollTimerRef.current = null;
        }
      } else {
        // Tab visible again -- repair both lifecycle and transcript gaps, then
        // resume the quiet cursor heartbeat.
        const key = sessionKeyRef.current;
        if (!key || isSessionMarkedNotFound(key)) return;
        void reconcileSessionActivity("visibility-return", true).then(async () => {
          if (isSessionMarkedNotFound(key)) return;
          await refreshServerQueue("visibility-return");
          if (isMountedRef.current && sessionKeyRef.current === key && !isSessionMarkedNotFound(key)) schedulePoll();
        });
      }
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
  }, [isSessionMarkedNotFound, reconcileSessionActivity, refreshServerQueue, schedulePoll]);

  const scheduleMutationReconcile = useCallback((
    delayMs: number,
    reason: string,
    mode: TranscriptSyncMode = "delta",
  ) => {
    const scheduled = scheduledMutationSyncRef.current;
    if (scheduled) {
      if (mode === "reset") scheduled.mode = "reset";
      scheduled.reasons.add(reason);
    } else {
      scheduledMutationSyncRef.current = { mode, reasons: new Set([reason]) };
    }
    if (mutationReconcileTimerRef.current) clearTimeout(mutationReconcileTimerRef.current);
    mutationReconcileTimerRef.current = setTimeout(() => {
      mutationReconcileTimerRef.current = null;
      const job = scheduledMutationSyncRef.current;
      scheduledMutationSyncRef.current = null;
      if (!job) return;
      chatDebug.log("fetch", "mutation-reconcile", {
        sessionKey: sessionKeyRef.current ?? undefined,
        data: { mode: job.mode, reasons: [...job.reasons], delayMs },
      }, [...job.reasons].join(", "));
      void requestTranscriptSync(job.mode, [...job.reasons].join(","));
    }, delayMs);
  }, [requestTranscriptSync]);

  // Compaction start/end broadcasts are refresh hints only. The animated
  // indicator comes from the durable typed transcript lifecycle, so reconnects
  // and a second viewer reconstruct the same state without client synthesis.
  // Debounce timer for transcript-mutation reconciles (coalesce a burst of
  // session_index.updated, e.g. streamed audio-chunk appends).
  useOrchestrationEvents(useCallback((event) => {
    if (event.entityId !== sessionKeyRef.current) return;
    if (isSessionMarkedNotFound(sessionKeyRef.current)) return;

    // Pull the durable start row promptly; reset after completion because
    // compaction rewrites transcript lineage and adds a native divider.
    if (event.type === "chat.compaction.start") {
      // The runtime has announced the episode. Its durable entries come after the call, so the card is drawn from
      // this until they do (hooks/useLiveCompaction.ts), keyed by the episode id the entries will carry.
      liveCompactionStarted(event.payload);
      scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "compaction-start");
      return;
    }
    if (event.type === "chat.compaction.end") {
      // In any outcome: a skip with no entries at all ends the card here, and a made one hands over to its entries.
      liveCompactionEnded(event.payload);
      // Every episode ends, however it ends: a skip, a refusal, a failure and an
      // interrupted one send the same event as a compaction that was made.
      // Only a completed one rewrites the transcript (a new lineage and a
      // native divider), so only it needs the whole window read again; any
      // other end has at most a terminal row to add, which a delta sync reads.
      const completed = (event.payload as { completed?: unknown } | undefined)?.completed === true;
      // Drop any unrelated command overlay, but never a reply that is being
      // written: the next turn can be streaming when an end arrives.
      if (!isRunningRef.current) setStreamingMessage(null);
      scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "compaction-end", completed ? "reset" : "delta");
      return;
    }
    // The stuck-turn notice (#778) is the activity snapshot's; these say to
    // read it now rather than at the watchdog's next probe.
    if (event.type === "chat.reply.stuck") {
      scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "reply-stuck");
      return;
    }
    if (event.type === "chat.reply.stuck.cleared") {
      setReplyStuck(false);
      return;
    }

    // session_index.updated is a coarse metadata feed, polled every 2.5s. Normal
    // runtime rows arrive through the targeted session.message push and must not
    // turn this signal into a 175-row fetch. Only structural actions reset the
    // recent window; append-like and unknown actions use the bounded delta path.
    if (event.type === "session_index.updated") {
      const action = (event.payload as { action?: string } | undefined)?.action;
      if (action === "message") {
        // New runtimes deliver persisted bodies through a targeted push. If an
        // older runtime rejects that method, retain correctness with the same
        // bounded cursor delta instead of falling back to a recent-window load.
        if (targetedMessageSubscriptionSupportedRef.current !== true) {
          scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "message-push-unavailable");
        }
        return;
      }
      if (action === "session_start") {
        scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "session-index-start");
        return;
      }
      if (action === "session_end") {
        scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "session-index-end");
        scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "session-index-end");
        return;
      }
      if (action === "message_delete" || action === "rewind" || action === "after_compaction") {
        scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, action, "reset");
        return;
      }
      if (
        action === "pin" ||
        action === "unpin" ||
        action === "project" ||
        action === "title" ||
        action === "picture" ||
        action === "kind"
      ) {
        return;
      }
      const delay = action === "append_message"
        ? RUNNING_APPEND_RECONCILE_DELAY_MS
        : MUTATION_RECONCILE_DELAY_MS;
      scheduleMutationReconcile(delay, action ?? "session-index-updated");
      if (action === "append_message") {
        // Explicit append RPCs can be the only terminal signal after a run
        // owned by another connection. Pair the bounded delta with a small
        // runtime-owned activity snapshot so stale local run state converges.
        scheduleActivityReconcile(delay, "session-index-append");
      }
      return;
    }
  }, [isSessionMarkedNotFound, liveCompactionEnded, liveCompactionStarted, scheduleActivityReconcile, scheduleMutationReconcile, setReplyStuck]));

  // Runtime reconnection: repair the subscription, lifecycle snapshot,
  // cursor-bounded transcript gap, and authoritative server composer queue.
  // Because queued messages live in SQLite on the server, a gateway restart
  // no longer requires client-side parking or resending (T-1214).
  useEffect(() => {
    setGatewayConnected(gateway.status === "connected");
    const unsub = gateway.onStatus((status) => {
      setGatewayConnected(status === "connected");
      if (status !== "connected") return;
      const key = sessionKeyRef.current;
      if (!key || isSessionMarkedNotFound(key)) return;
      void (async () => {
        // Listener registration survives reconnect in the UI process, but
        // the runtime's targeted registry belongs to the new connection.
        // Subscribe first, then close the pre-subscription gap by cursor.
        await ensureTargetedMessageSubscription(key);
        if (!isMountedRef.current || sessionKeyRef.current !== key) return;
        await reconcileSessionActivity("gateway-reconnect", true);
        if (!isMountedRef.current || sessionKeyRef.current !== key) return;
        await refreshServerQueue("gateway-reconnect");
        if (!isMountedRef.current || sessionKeyRef.current !== key) return;
        if (!isSessionMarkedNotFound(key)) schedulePoll();
      })();
    });
    return unsub;
  }, [
    ensureTargetedMessageSubscription,
    gateway,
    isSessionMarkedNotFound,
    reconcileSessionActivity,
    refreshServerQueue,
    schedulePoll,
  ]);

  // Quiet-run reconciliation: when the UI believes a run is active but the stream
  // goes quiet, reconcile against `chat.activity`, the runtime-owned session
  // state snapshot. This is deliberately a state check, not a local timeout
  // guess: activity decides whether the UI remains active, adopts a missed run,
  // or clears to waiting/failed/stopped.
  // This path must remain non-destructive. Only an explicit user action may
  // send `chat.abort`.
  useEffect(() => {
    const WATCHDOG_INTERVAL_MS = 3_000;
    const timer = setInterval(() => {
      if (!isMountedRef.current || !sessionKeyRef.current) return;
      if (!isRunningRef.current) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;

      const now = Date.now();
      const silenceSince = Math.max(lastWsEventRef.current, runAdoptedAtRef.current);
      const silenceMs = now - silenceSince;

      // If we got a WS event recently, the run is healthy
      if (silenceMs < ACTIVITY_RECONCILE_SILENCE_MS) return;

      const sessionKey = sessionKeyRef.current;

      // Reconcile with runtime-owned session activity in case the stream
      // slipped but the session has moved on.
      if (
        now - lastWatchdogActivityProbeAtRef.current <
        WATCHDOG_ACTIVITY_PROBE_INTERVAL_MS
      ) {
        return;
      }
      lastWatchdogActivityProbeAtRef.current = now;
      chatDebug.log("state", "stale-run-watchdog", { sessionKey },
        `No WS activity for ${Math.round(silenceMs / 1000)}s, reconciling activity`);
      // The 60-second cursor heartbeat already repairs transcript gaps. If the
      // activity method itself is unavailable, do not turn this 15-second state
      // probe into another history polling loop.
      void reconcileSessionActivity("stale-run-watchdog", false, false);
    }, WATCHDOG_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [reconcileSessionActivity]);

  // -------------------------------------------------------------------------
  // Tier 1: WebSocket streaming (persistent, session-scoped)
  // -------------------------------------------------------------------------

  // Emit the current displayed text + tools as a streaming message.
  // Defined outside sendMessage so the persistent listener can use it.
  // Caches the last emitted text + tool count to skip redundant state
  // updates (which would cause expensive re-renders on every frame).

  const emitStreamingMsg = useCallback((displayText: string, forceUpdate?: boolean) => {
    const key = sessionKeyRef.current ?? "";
    const transformedText = transformRef.current
      ? transformRef.current({
          text: displayText,
          runId: activeRunIdRef.current ?? "",
          done: false,
          sessionKey: key,
        })
      : displayText;

    // Never let transformed text shrink on screen -- if the transform
    // strips content (e.g. artifact blocks mid-stream), hold the previous
    // text until the new transformed output catches up.
    const last = lastEmittedRef.current;
    const effectiveText = transformedText.length >= last.text.length
      ? transformedText
      : last.text;

    const toolCount = streamToolsRef.current.length;
    const toolsDone = streamToolsRef.current.filter((t) => t.done).length;
    const reasoningLen = streamReasoningRef.current.length;
    if (
      !forceUpdate &&
      effectiveText === last.text &&
      toolCount === last.toolCount &&
      toolsDone === last.toolsDone &&
      reasoningLen === last.reasoningLen
    ) {
      return; // identical output -- skip re-render
    }
    last.text = effectiveText;
    last.toolCount = toolCount;
    last.toolsDone = toolsDone;
    last.reasoningLen = reasoningLen;

    // One visual reply must keep one arrival timestamp. Tool start/result
    // events rebuild the overlay, but treating each rebuild as newly created
    // re-arms message/avatar entrance animations whenever assistant-ui has to
    // reconcile the live overlay with a durable transcript row.
    setStreamingMessage((previous) =>
      buildStreamingMessage(
        effectiveText,
        streamToolsRef.current,
        previous?.createdAt,
        streamReasoningRef.current,
      ),
    );
  }, []);

  // The revealed text to its last whole word (lib/stream-reveal). The rest of a word follows as it is revealed, or once
  // the model has stopped in the middle of it.
  const shownWords = useCallback(() => {
    const revealed = displayedTextRef.current;
    return revealed.slice(0, wholeWordsLength(streamTextRef.current, revealed.length));
  }, []);

  // Animation loop: progressively reveal characters from streamTextRef
  // toward the full target text. The pace follows the backlog and the time
  // each frame took (lib/stream-reveal), so a fast model cannot leave the
  // screen behind and the end of a run has almost nothing left to jump.
  const animateText = useCallback((frameAt?: number) => {
    animFrameRef.current = null;
    const target = streamTextRef.current;
    const current = displayedTextRef.current;

    const now = typeof frameAt === "number" ? frameAt : performance.now();
    if (current.length >= target.length) {
      lastRevealFrameAtRef.current = null;
      const since = (caughtUpAtRef.current ??= now);
      if (now - since < HELD_WORD_MS && shownWords().length < target.length) {
        animFrameRef.current = requestAnimationFrame(animateText);
        return;
      }
      caughtUpAtRef.current = null;
      if (target) emitStreamingMsg(target);
      return; // caught up
    }
    caughtUpAtRef.current = null;

    const previous = lastRevealFrameAtRef.current;
    const elapsedMs = previous === null ? REVEAL_DEFAULT_FRAME_MS : now - previous;
    lastRevealFrameAtRef.current = now;

    const nextLen = nextRevealLength(current.length, target.length, elapsedMs);
    displayedTextRef.current = target.slice(0, nextLen);
    emitStreamingMsg(shownWords());
    animFrameRef.current = requestAnimationFrame(animateText);
  }, [emitStreamingMsg, shownWords]);

  const startAnimation = useCallback(() => {
    if (!animFrameRef.current) {
      // A new burst has no previous frame to measure from; a stale stamp from
      // a cancelled loop would read as one very long frame.
      lastRevealFrameAtRef.current = null;
      animFrameRef.current = requestAnimationFrame(animateText);
    }
  }, [animateText]);

  const ingestLiveToolEvent = useCallback((payload: AgentEventPayload) => {
    if (payload.stream !== "tool" || !payload.data) return;
    const frameKey = liveToolFrameKey(payload);
    if (frameKey) {
      if (liveToolFramesRef.current.has(frameKey)) return;
      liveToolFramesRef.current.add(frameKey);
    }

    const { toolCallId, name, result, partialResult } = payload.data;
    const phase = payload.data.phase;
    if (!toolCallId || !name) return;
    // A tools_load carrying a call is shown as the tool it ran (#807).
    const { toolName: shownName, args } = unwrapToolsLoadCall(name, payload.data.args);

    ingestToolTeamChatEvent(payload);
    const existing = streamToolsRef.current.find((tool) => tool.toolCallId === toolCallId);
    if (phase === "start") {
      if (!existing) {
        streamToolsRef.current = [
          ...streamToolsRef.current,
          { toolCallId, toolName: shownName, args, done: false },
        ];
        chatDebug.log("state", "tool-added", { sessionKey, runId: payload.runId },
          `${name} [${toolCallId.slice(-6)}] total=${streamToolsRef.current.length}`);
      }
    } else if (phase === "update" && existing) {
      existing.result = partialResult ?? existing.result;
    } else if (phase === "end" || phase === "result") {
      // A viewer can attach after the start frame. Synthesize the tool from its
      // completion so side effects and completed cards still land immediately.
      let tool = existing;
      if (!tool) {
        tool = { toolCallId, toolName: shownName, args, done: false };
        streamToolsRef.current = [...streamToolsRef.current, tool];
        chatDebug.log("state", "tool-end-without-start", { sessionKey, runId: payload.runId },
          `${name} [${toolCallId.slice(-6)}] synthesized (start missed)`);
      }
      tool.done = true;
      // Below full verbosity the runtime strips the result but keeps what a
      // tools_load attached; stand that in so the line and the log can name
      // the tools now rather than after the durable row.
      const toolsLoaded = payload.data.toolsLoaded;
      const standIn =
        result === undefined && toolsLoaded
          ? { status: "ok", loaded: toolsLoaded.loaded ?? [], toolsets: toolsLoaded.toolsets ?? [] }
          : undefined;
      tool.result = result ?? standIn ?? tool.result;
      tool.isError = Boolean(payload.data.isError);
      chatDebug.log("state", "tool-done", { sessionKey, runId: payload.runId },
        `${name} [${toolCallId.slice(-6)}] isError=${tool.isError}`);
      if (
        name === "tools_load" &&
        !tool.isError &&
        isToolsLoadAutoContinuationScheduled(tool.result)
      ) {
        markAutoContinuationPending({
          source: "tool-result",
          kind: "tools_load",
          sourceRunId: payload.runId,
          sessionKey,
        });
        scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "tools-load-result");
      }
      onToolCompleteRef.current?.({
        toolName: tool.toolName,
        toolCallId: tool.toolCallId,
        args: tool.args,
        result: tool.result,
        isError: tool.isError,
      });
    }
    emitStreamingMsg(shownWords());
  }, [
    emitStreamingMsg,
    ingestToolTeamChatEvent,
    markAutoContinuationPending,
    scheduleActivityReconcile,
    sessionKey,
    shownWords,
  ]);

  // Persistent agent event listener -- lives for the lifetime of the
  // sessionKey.  Filters by sessionKey so follow-up runs (new runIds on the
  // same session) are picked up immediately.
  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("agent", (raw: unknown) => {
      const p = raw as AgentEventPayload;

      // Filter: only events for our session
      if (p.sessionKey !== sessionKey) return;
      // A run still waiting in a lane to start (lifecycle `queued`, runtime
      // queued-runs.ts) has done nothing yet: it is no progress for a turn
      // ahead of it that looks stuck.
      const isQueuedNotice = p.stream === "lifecycle" && p.data?.phase === "queued";
      if (!isQueuedNotice) {
        lastWsEventRef.current = Date.now();
        // Any event of the run is progress: a stuck notice goes at once.
        setReplyStuck(false);
      }

      // Debug: log every event for this session
      const evtLabel = p.stream === "lifecycle" || p.stream === "tool"
        ? `${p.stream}:${p.data?.phase ?? "?"}`
        : p.stream;
      chatDebug.log("ws", evtLabel, {
        sessionKey: p.sessionKey,
        runId: p.runId,
        gatewaySeq: p.seq,
        data: p.stream === "assistant"
          ? { textLen: p.data?.text?.length, deltaLen: p.data?.delta?.length }
          : p.data,
      }, p.stream === "tool" ? `${p.data?.name} [${p.data?.toolCallId?.slice(-6)}]` : evtLabel);

      // Track the active run.  When we see a lifecycle:start for a run we
      // didn't initiate (follow-up), adopt it.
      if (p.stream === "lifecycle" && p.data?.phase === "start") {
        // Reject events from runs we explicitly cancelled
        if (cancelledRunIdsRef.current.has(p.runId)) {
          chatDebug.log("state", "start-rejected-cancelled", { sessionKey, runId: p.runId },
            "Ignoring lifecycle:start for cancelled run");
          return;
        }
        // New run starting on our session -- enter streaming mode
        if (activeRunIdRef.current !== p.runId) {
          clearAutoContinuationPending("lifecycle-start", sessionKey);
          // Flush the previous run's streamed text into server messages
          // before starting a new overlay.
          if (streamTextRef.current || streamToolsRef.current.length > 0) {
            chatDebug.log("state", "flush-prev-run", { sessionKey, runId: activeRunIdRef.current },
              `Flushing prev run text(${streamTextRef.current.length}) tools(${streamToolsRef.current.length})`);
            void syncTranscriptDelta("new-run-flush-previous");
          }
          resetStreamState();
          liveToolFramesRef.current.clear();
          activeRunIdRef.current = p.runId;
        }
        queuedSendGraceUntilRef.current = 0;
        streamGenRef.current += 1;
        chatDebug.log("state", "run-adopted", { sessionKey, runId: p.runId },
          `gen=${streamGenRef.current}`);
        setStreamingMessage(null);
        setCooldownWait(null);
        setIsRunning(true);
        return;
      }

      // Compaction is handled ABOVE the run-tracking guard on purpose.
      //
      // Compaction can run without this client tracking a run -- a manual
      // /compact, or a compaction adopted from another tab -- and the guard
      // below drops every event for an untracked run. Handling it here is what
      // makes compaction count as activity rather than looking like a frozen
      // chat: the operator reported it "often seems to miss that".
      if (p.stream === "compaction") {
        const phase = p.data?.phase;
        if (phase === "start") {
          // The compaction's card says what is happening (hooks/useLiveCompaction.ts), so this frame no
          // longer makes the chat look like it is working: no running turn and no empty reply for it. A
          // turn that is running (a compaction at its seam) already has its own. The frame is a push and the
          // announced start is polled, up to 2.5 s behind it, so the frame is what names the record first when it
          // carries the episode (`data.episodeId`, the id the announcement and the entries carry): a record made
          // from a frame that names none is named later, and the card remounts once when it is.
          liveCompactionSeen(typeof p.data?.episodeId === "string" ? p.data.episodeId : undefined);
          chatDebug.log("state", "compaction-start", { sessionKey, runId: p.runId },
            `gen=${streamGenRef.current}`);
        } else if (phase === "end") {
          liveCompactionStopped();
          // The call is over and the entries it wrote are in the transcript (the frame is a push; the announcer's end
          // is up to 2.5 s behind it). A turn that compacted at its seam goes on at once, so read them now: until
          // they are, the live card stands at the tail, below the reply that resumed.
          scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "compaction-frame-end");
          chatDebug.log("state", "compaction-end", { sessionKey, runId: p.runId },
            `completed=${String(p.data?.completed)}`);
        }
        return;
      }

      // Ignore events from runs we're not tracking
      if (!activeRunIdRef.current || p.runId !== activeRunIdRef.current) {
        chatDebug.log("state", "event-ignored", { sessionKey, runId: p.runId },
          `Not tracking this run (active=${activeRunIdRef.current?.slice(-6) ?? "none"})`);
        return;
      }

      // A held frame of the message a delivered interruption closed is that
      // message's, already in its durable row: drawn live, it repeated the
      // finished reply below the interruption (T-50c00f0f7f3d).
      const lateFrameLane = p.stream === "assistant" ? "text" : p.stream === "thinking" ? "reasoning" : null;
      if (lateFrameLane && typeof p.data?.text === "string" && p.data.text) {
        if (isLateFrameOfClosedMessage(
          closedStreamTextRef.current,
          { runId: p.runId, lane: lateFrameLane, value: p.data.text },
        )) {
          chatDebug.log("state", "late-frame-of-closed-message", { sessionKey, runId: p.runId },
            `${p.stream} text(${p.data.text.length}) dropped after the split`);
          return;
        }
        // A frame of a new message: the closed one has nothing more to send.
        closedStreamTextRef.current = null;
      }

      if (p.stream === "assistant" && p.data?.text) {
        streamTextRef.current = p.data.text;
        startAnimation();
      }

      // The runtime streams reasoning as its own lane; the overlay carries it
      // as a thinking block so the progress line can say what the model is
      // thinking about and the log can open to it.
      if (p.stream === "thinking" && typeof p.data?.text === "string" && p.data.text) {
        streamReasoningRef.current = p.data.text;
        emitStreamingMsg(shownWords());
      }

      if (p.stream === "tool") ingestLiveToolEvent(p);

      if (p.stream === "lifecycle") {
        const phase = p.data?.phase;
        if (phase === "end" || (phase === "error" && p.data?.fallbackPending !== true)) {
          terminalTeamChatReconcileRef.current = true;
        }
        // Sticky fallback promotion: the runtime moved the session's model
        // selection onto the fallback that answered. Update the override live so
        // the composer picker follows without waiting for the next history poll.
        // Transient fallbacks (promoted=false) leave the selection alone but
        // surface a live "selected X, running on Y" notice for the chip.
        if (phase === "fallback") {
          lastFallbackRunIdRef.current = typeof p.runId === "string" ? p.runId : null;
          replaceFallbackOnReadRef.current = false;
          const prov = typeof p.data?.activeProvider === "string" ? p.data.activeProvider : "";
          const model = typeof p.data?.activeModel === "string" ? p.data.activeModel : "";
          if (p.data?.promoted === true) {
            if (prov && model) {
              chatDebug.log("state", "fallback-promoted", { sessionKey, runId: p.runId }, `${prov}/${model}`);
              setModelOverride(`${prov}/${model}`);
              // A promoted fallback is routing's move, not the agent's or Auto's,
              // and the chip says so with the model that failed, as the runtime
              // records it (modelPromotedFrom); the next read brings its record.
              setModelInitiatedBy(null);
              const failedProv = typeof p.data?.selectedProvider === "string" ? p.data.selectedProvider : "";
              const failedModel = typeof p.data?.selectedModel === "string" ? p.data.selectedModel : "";
              setModelChosenBy(
                failedProv && failedModel ? { by: "fallback", from: `${failedProv}/${failedModel}` } : null,
              );
            }
            setSessionModelFallback(null);
          } else if (prov && model) {
            const selProv =
              typeof p.data?.selectedProvider === "string" ? p.data.selectedProvider : "";
            const selModel = typeof p.data?.selectedModel === "string" ? p.data.selectedModel : "";
            const selected = selProv && selModel ? `${selProv}/${selModel}` : null;
            const active = `${prov}/${model}`;
            if (selected && selected !== active) {
              chatDebug.log("state", "fallback-transient", { sessionKey, runId: p.runId }, `${selected} -> ${active}`);
              setSessionModelFallback({
                selected,
                active,
                reason: typeof p.data?.reasonSummary === "string" ? p.data.reasonSummary : null,
              });
            }
          }
        }
        // The selected model answers again. The channel runner says so
        // (`fallback_cleared`); the web chat's run says nothing and simply
        // ends without a fallback frame, so a run that ends cleanly while a
        // notice is up re-reads the session's own notice: still falling back
        // keeps it (the channel runner reports only the transition), recovered
        // clears it. Before this the amber chip stayed until a reload.
        if (phase === "fallback_cleared") {
          lastFallbackRunIdRef.current = null;
          setSessionModelFallback(null);
        } else if (
          phase === "end" &&
          sessionModelFallbackRef.current &&
          (p.data as { aborted?: unknown } | undefined)?.aborted !== true &&
          (typeof p.runId !== "string" || p.runId !== lastFallbackRunIdRef.current)
        ) {
          if (sessionKey) {
            void refreshSessionSettingsRef.current?.(sessionKey, { replaceFallback: true });
          }
        }
        // Attempt-level failover error: the runtime's model-fallback loop still
        // owns this run and a configured fallback is about to retry under the
        // SAME runId (server-chat withholds the chat error frame and durable
        // entry for the same reason). Treating it as terminal here painted a
        // false error card and stopped the spinner between attempts -- ignore
        // it and keep streaming; the run's true terminal event follows (a clean
        // "end" on the fallback candidate, or the run-level error after every
        // candidate failed, which carries no fallbackPending tag).
        if (phase === "error" && p.data?.fallbackPending === true) {
          chatDebug.log("state", "lifecycle:error-fallback-pending", { sessionKey, runId: p.runId },
            "Attempt-level failover; fallback retry pending under same runId -- keeping run active");
          return;
        }
        if (phase === "end" || phase === "error") {
          chatDebug.log("state", `lifecycle:${phase}`, { sessionKey, runId: p.runId },
            `text=${streamTextRef.current.length} tools=${streamToolsRef.current.length} displayed=${displayedTextRef.current.length}`);

          // Cancel any pending animation and show final text immediately
          if (animFrameRef.current) {
            cancelAnimationFrame(animFrameRef.current);
            animFrameRef.current = null;
          }
          displayedTextRef.current = streamTextRef.current;
          // On run end, reset the monotonic guard so the final transformed
          // text is authoritative (artifact blocks are fully stripped).
          lastEmittedRef.current = { text: "", toolCount: 0, toolsDone: 0, reasoningLen: 0 };
          emitStreamingMsg(displayedTextRef.current, true);

          // Terminal failures are durable typed transcript entries written by
          // the runtime. Reconcile that authoritative row instead of appending
          // a browser-only assistant error at the bottom of the thread.
          const hasError = phase === "error" || p.data?.error;
          const runModelFailure = hasError ? p.data?.modelFailure : undefined;
          const runErrorText = hasError
            ? stringifyRunError(
                p.data?.error,
                "The agent run failed. No detailed error was captured.",
              )
            : undefined;
          if (hasError) {
            clearAutoContinuationPending("lifecycle-error", sessionKey);
          }

          const completedRunId = activeRunIdRef.current;
          const runSuccess = phase !== "error" && !p.data?.error;
          const continuationPending = runSuccess && (
            Boolean(getActiveAutoContinuationPending()) ||
            hasToolsLoadContinuationCandidate(streamToolsRef.current)
          );
          if (!continuationPending) {
            queuedSendGraceUntilRef.current = 0;
          }
          activeRunIdRef.current = null;
          noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, typeof p.runId === "string" ? p.runId : completedRunId);
          if (continuationPending) {
            setCooldownWait(null);
            setIsRunning(true);
            setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "lifecycle-continuation-handoff");
            chatDebug.log("state", "run-ended-awaiting-continuation", { sessionKey, runId: completedRunId },
              "Keeping thread active for tools_load continuation");
          } else {
            setIsRunning(false);
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, `lifecycle-${phase}`);
          }
          // Converge the authoritative tail, then clear the streaming overlay.
          // Guard: if a new run started while we were fetching, don't wipe
          // the new streaming message.
          const gen = streamGenRef.current;
          chatDebug.log("fetch", "post-run-sync-start", { sessionKey, runId: completedRunId },
            `gen=${gen}`);
          void syncTranscriptDelta(`lifecycle-${phase}`).then((messages) => {
            if (!isMountedRef.current) return;
            if (sessionKeyRef.current !== sessionKey) return;
            if (streamGenRef.current !== gen) {
              chatDebug.log("state", "post-run-fetch-stale", { sessionKey, runId: completedRunId },
                `gen was ${gen}, now ${streamGenRef.current} -- skipping overlay clear`);
              return;
            }
            if (continuationPending && getActiveAutoContinuationPending()) {
              chatDebug.log("state", "overlay-kept-for-continuation", { sessionKey, runId: completedRunId },
                "Auto-continuation still pending after post-run fetch");
              return;
            }

            chatDebug.log("state", "overlay-cleared", { sessionKey, runId: completedRunId },
              "Streaming message cleared after fetch");
            setStreamingMessage(null);
            resetStreamState();

            // Fire onRunComplete from the snapshot this sync just applied. The
            // old path fetched the same 175-row page a second time here.
            if (onRunCompleteRef.current && sessionKey && completedRunId) {
              const authoritativeMessages = messages ?? serverMessagesRef.current;
              chatDebug.log("fetch", "run-complete-callback", { sessionKey, runId: completedRunId },
                `${authoritativeMessages.length} messages`);
              onRunCompleteRef.current({
                sessionKey,
                runId: completedRunId,
                messages: authoritativeMessages,
                success: runSuccess,
                error: runErrorText,
                ...(runModelFailure !== undefined ? { modelFailure: runModelFailure } : {}),
              });
            }
          });
        }
      }
    });

    return unsub;
  }, [
    sessionKey,
    gateway,
    clearAutoContinuationPending,
    emitStreamingMsg,
    shownWords,
    getActiveAutoContinuationPending,
    ingestLiveToolEvent,
    liveCompactionSeen,
    liveCompactionStopped,
    markAutoContinuationPending,
    resetStreamState,
    scheduleActivityReconcile,
    scheduleMutationReconcile,
    setIsRunning,
    setReplyStuck,
    startAnimation,
    syncTranscriptDelta,
  ]);

  // A viewer can attach after a run started (including a Telegram-originated
  // turn), in which case live tool updates arrive on the session-scoped mirror
  // rather than the initiating connection's run-scoped `agent` stream.
  useEffect(() => {
    if (!sessionKey) return;
    return gateway.on("session.tool", (raw: unknown) => {
      const payload = raw as AgentEventPayload;
      if (payload.sessionKey !== sessionKey || payload.stream !== "tool") return;
      // A frame still on its way when the run was stopped does not take the run up again.
      if (!activeRunIdRef.current && cancelledRunIdsRef.current.has(payload.runId)) return;
      setReplyStuck(false);
      if (!activeRunIdRef.current) {
        liveToolFramesRef.current.clear();
        activeRunIdRef.current = payload.runId;
        streamGenRef.current += 1;
        setCooldownWait(null);
        setIsRunning(true);
      }
      if (activeRunIdRef.current !== payload.runId) return;
      ingestLiveToolEvent(payload);
    });
  }, [
    gateway,
    ingestLiveToolEvent,
    sessionKey,
    setIsRunning,
    setReplyStuck,
  ]);

  // Typed transcript appends are already broadcast after persistence by the
  // runtime. Consume every row once; the cursor delta is only a repair path for
  // dropped/gapped pushes, not a reason to replay the recent window.
  // A layout effect installs this before the passive initial-open effect can
  // activate its server-side subscription. A click-time early open temporarily
  // buffers pushes, then transfers them here after this listener is installed.
  useLayoutEffect(() => {
    if (!sessionKey) return;

    const handleSessionMessage = (raw: unknown) => {
      const receivedAtMs = Date.now();
      const event = raw as {
        sessionKey?: unknown;
        message?: unknown;
        messageId?: unknown;
        messageSeq?: unknown;
        playerOneSessionVersion?: unknown;
      };
      if (event.sessionKey !== sessionKey) return;
      clearSessionNotFound(sessionKey);
      if (!event.message || typeof event.message !== "object" || Array.isArray(event.message)) {
        return;
      }
      let mapped = mapRawChatMessages([event.message as Record<string, unknown>]);
      const eventMessageId = typeof event.messageId === "string" ? event.messageId : undefined;
      const rawSeq = typeof event.messageSeq === "number" && Number.isFinite(event.messageSeq)
        ? Math.max(0, Math.floor(event.messageSeq))
        : 0;
      // The runtime normally embeds the same identity in `__playerOne`, but
      // retain compatibility with emitters that only put it on the event.
      if (mapped.length === 1 && (eventMessageId || rawSeq > 0)) {
        const message = mapped[0];
        mapped = [{
          ...message,
          ...(!message.messageId && eventMessageId ? { messageId: eventMessageId } : {}),
          ...(maxTranscriptSeq(message) == null && rawSeq > 0
            ? { transcriptSeqs: [rawSeq] }
            : {}),
        }];
      }
      mapped = attachLiveUsageAccounting(
        serverMessagesRef.current,
        mapped,
        event.playerOneSessionVersion,
      );
      const rawMessage = event.message as { timestamp?: unknown };
      chatDebug.log(
        "ws",
        "timeline:session.message",
        {
          sessionKey,
          data: {
            receivedAtMs,
            eventMessageId,
            eventMessageSeq: event.messageSeq,
            serverMessageTimestamp: rawMessage.timestamp,
            mapped: mapped.map(chatTraceMessage),
          },
        },
        `id=${eventMessageId ?? "?"} seq=${rawSeq || "?"}`,
      );
      const visibleMapped: RawChatMessage[] = [];
      const heldMessageIds: string[] = [];
      for (const message of mapped) {
        if (maxTranscriptSeq(message) == null) {
          heldMessageIds.push(message.messageId ?? eventMessageId ?? "unknown");
          bubbleHeld(message);
        } else {
          visibleMapped.push(message);
        }
      }
      if (heldMessageIds.length > 0) {
        chatDebug.log(
          "state",
          "message-push-unsequenced-held",
          {
            sessionKey,
            data: { heldMessageIds },
          },
          `${heldMessageIds.length} row(s) awaiting sequence`,
        );
        scheduleMutationReconcile(
          MUTATION_RECONCILE_DELAY_MS,
          "message-awaiting-sequence",
        );
      }
      acknowledgePendingSendsFromMessages(visibleMapped, "message-push");

      // This tab opened onto an empty pending snapshot (a new chat reloaded
      // mid-first-turn, before its rows were readable). A pushed row proves the
      // transcript is readable NOW -- readability follows the first flush, not
      // any elapsed time -- so spend the one-shot flag on a single reset sync.
      // That sync brings in the rows written before this tab subscribed,
      // notably the user's own message, which is what retires its outbox row.
      // Cleared BEFORE the call, so repeated pushes cannot stack fetches.
      if (pendingOpenRecoveryRef.current && !historyCursorRef.current) {
        pendingOpenRecoveryRef.current = false;
        chatDebug.log("fetch", "pending-open-recovery", { sessionKey },
          "pushed row proves the transcript is readable; syncing");
        void requestTranscriptSyncRef.current?.("reset", "pending-open-recovery");
      }
      const cursor = historyCursorRef.current;
      if (cursor && rawSeq > 0) {
        const observedThrough = Math.max(cursor.latestSeq, lastPushedTranscriptSeqRef.current);
        if (rawSeq > observedThrough + 1) {
          scheduleMutationReconcile(MUTATION_RECONCILE_DELAY_MS, "session-message-gap");
        }
        // Push sequence is a gap hint only. The pager owns the authoritative
        // cursor and lineage, so an out-of-order or legacy push can never make
        // the browser skip raw transcript rows.
        lastPushedTranscriptSeqRef.current = Math.max(observedThrough, rawSeq);
      }

      const pushVersions = new Map<string, number>();
      for (const message of visibleMapped) {
        const pushKey = message.messageId ?? (rawSeq > 0 ? `seq:${rawSeq}` : null);
        if (pushKey) {
          pushedTranscriptVersionRef.current += 1;
          pushVersions.set(pushKey, pushedTranscriptVersionRef.current);
          pushedTranscriptMessagesRef.current.set(pushKey, {
            message,
            version: pushedTranscriptVersionRef.current,
          });
        }
        for (const [id, provisional] of provisionalTeamChatMessagesRef.current) {
          if (
            sameTeamChatMessage(message, provisional) ||
            collidingTeamChatId(message, provisional)
          ) {
            provisionalTeamChatMessagesRef.current.delete(id);
          }
        }
      }
      lastWsEventRef.current = Date.now();
      if (visibleMapped.length === 0) return;

      // Paint the persisted row synchronously. Attachment hydration is an
      // optional second pass; ordinary text/tool pushes must never wait on a
      // promise before becoming visible or before a terminal callback reads
      // the current transcript snapshot.
      const immediate = coverIfAtStart(sessionKey, serverMessagesRef.current, mergeTranscriptDelta(serverMessagesRef.current, visibleMapped));
      serverMessagesRef.current = immediate;
      lastMsgCountRef.current = immediate.length;
      setServerMessages(immediate);

      void injectPersistedAttachments(visibleMapped, gateway).then((withAttachments) => {
        if (!isMountedRef.current || sessionKeyRef.current !== sessionKey) return;
        if (withAttachments === visibleMapped) return;
        const stillCurrent: RawChatMessage[] = [];
        for (const message of withAttachments) {
          const pushKey = message.messageId ?? (rawSeq > 0 ? `seq:${rawSeq}` : null);
          if (!pushKey) {
            stillCurrent.push(message);
            continue;
          }
          const expectedVersion = pushVersions.get(pushKey);
          const pushed = pushedTranscriptMessagesRef.current.get(pushKey);
          if (!pushed || pushed.version !== expectedVersion) continue;
          pushedTranscriptMessagesRef.current.set(pushKey, { ...pushed, message });
          stillCurrent.push(message);
        }
        if (stillCurrent.length === 0) return;
        const next = coverIfAtStart(sessionKey, serverMessagesRef.current, mergeTranscriptDelta(serverMessagesRef.current, stillCurrent));
        serverMessagesRef.current = next;
        lastMsgCountRef.current = next.length;
        setServerMessages(next);
      }).catch(() => {});
    };

    const unsub = gateway.on("session.message", handleSessionMessage);
    const releaseMountedSubscriptionLease =
      acquireSessionMessageSubscriptionLease(gateway, sessionKey);
    const earlyOpen = claimEarlyChatOpen(gateway, sessionKey);
    earlyChatOpenClaimRef.current = earlyOpen;
    for (const bufferedEvent of earlyOpen?.takeBufferedEvents() ?? []) {
      handleSessionMessage(bufferedEvent);
    }

    return () => {
      unsub();
      if (earlyChatOpenClaimRef.current === earlyOpen) {
        earlyChatOpenClaimRef.current = null;
      }
      releaseMountedSubscriptionLease();
      earlyOpen?.release();
      // The early claim owns cleanup for its original socket. This ordinary
      // release is blocked by that claim while the socket is still current,
      // but cleans a replacement socket if the hook re-subscribed after a
      // reconnect.
      releaseSessionMessageSubscription(gateway, sessionKey);
    };
  }, [acknowledgePendingSendsFromMessages, bubbleHeld, clearSessionNotFound, coverIfAtStart, gateway, scheduleMutationReconcile, sessionKey]);

  // -------------------------------------------------------------------------
  // The chat's model and effort settings, kept current between full syncs
  // -------------------------------------------------------------------------
  // The composer's picker shows this chat's pin, its resolved effort and where
  // it came from, the route's per-entry levels, fast mode and the fallback
  // notice. A full sync reads them all, but it runs only on open, reset or a
  // delta failure, so a change made elsewhere used to wait for the next one:
  // another tab or an agent's `models switch` moved the model (the
  // sessions.changed broadcast carries the session's last RUN model, not its
  // pin, so it cannot say), and an Admin effort default or a route change moved
  // an inherited level. This re-reads the cheap chat.activity snapshot and
  // applies only the settings half; run state is left to its own reconcile.
  //
  // The fallback notice is the exception. The web chat's run (agent RPC)
  // sends the `fallback` frame live but never stores the notice, so its
  // snapshot always reads none: only the end-of-run read, made because a run
  // finished without falling back, may take the notice down from it. Any
  // other read keeps the notice on screen unless the snapshot names another;
  // a promotion, a `fallback_cleared` frame and a manual switch clear it on
  // their own. Before, a config edit or a cooldown ending hid the amber
  // trigger while runs were still landing on the fallback.
  const refreshSessionSettings = useCallback(async (
    key: string,
    options: SessionSettingsRefreshOptions = {},
  ) => {
    if (isSessionMarkedNotFound(key)) return;
    if (options.replaceFallback) replaceFallbackOnReadRef.current = true;
    const seq = ++sessionSettingsReadSeqRef.current;
    try {
      const res = await gateway.request("chat.activity", { sessionKey: key });
      if (
        !res.ok ||
        !isMountedRef.current ||
        seq <= lastAppliedSettingsGenRef.current ||
        sessionKeyRef.current !== key
      ) return;
      // An answer with no snapshot says nothing about the settings; explicit
      // null fields in a snapshot do clear them.
      if (!res.payload || typeof res.payload !== "object" || Array.isArray(res.payload)) return;
      const settings = sessionSettingsFromActivity(res.payload);
      const activityPayload = res.payload as { sessionActivity?: unknown; activity?: unknown };
      const refreshedActivity = normalizeSessionActivity(
        activityPayload.sessionActivity ?? activityPayload.activity,
      );
      lastAppliedSettingsGenRef.current = seq;
      settingsKeyRef.current = key;
      setSessionSettingsKey(settings.damagedChat ? null : key);
      noteDamagedChat(key, settings.damagedChat);
      if (refreshedActivity) {
        setCooldownWait(
          refreshedActivity.state === "waiting_for_reset"
            ? (refreshedActivity.cooldownWait ?? null)
            : null,
        );
      }
      setModelOverride(settings.modelOverride);
      setModelInitiatedBy(settings.modelInitiatedBy);
      setModelChosenBy(settings.modelChosenBy);
      setSessionThinkingLevel(settings.thinkingLevel);
      setSessionThinkingLevelIsOverride(settings.thinkingLevelIsOverride);
      setSessionThinkingLevelSource(settings.thinkingLevelSource);
      setSessionRouteThinking(settings.routeThinking);
      setSessionFastMode(settings.fastMode);
      setSessionAccountBilling((current) =>
        sameAccountBilling(current, settings.accountBilling) ? current : settings.accountBilling,
      );
      setSessionRouteDecision((current) =>
        sameRouteDecision(current, settings.routeDecision) ? current : settings.routeDecision,
      );
      setSessionTemporaryFallback((current) =>
        sameTemporaryFallback(current, settings.temporaryFallback)
          ? current
          : settings.temporaryFallback,
      );
      if (settings.repinNotice) {
        setSessionRepinNotice((current) =>
          sameRepinNotice(current, settings.repinNotice) ? current : settings.repinNotice,
        );
      }
      const replaceFallback = replaceFallbackOnReadRef.current;
      replaceFallbackOnReadRef.current = false;
      if (replaceFallback || settings.modelFallback) {
        setSessionModelFallback((current) =>
          sameModelFallback(current, settings.modelFallback) ? current : settings.modelFallback,
        );
      }
    } catch {
      // A failed read costs nothing: the next trigger or full sync carries it.
    }
  }, [gateway, isSessionMarkedNotFound, noteDamagedChat]);
  refreshSessionSettingsRef.current = refreshSessionSettings;

  const notifyDirectSessionSettingsApplied = useCallback(
    (applied: {
      modelOverride?: string | null;
      thinkingLevel?: string | null;
      thinkingLevelIsOverride?: boolean | null;
      thinkingLevelSource?: string | null;
      fastMode?: boolean | null;
      cooldownWaitCleared?: boolean;
    }) => {
      const key = sessionKeyRef.current;
      // Newest-applied-wins: advance the settings generation so any in-flight
      // chat.activity or history poll started before this sessions.patch cannot
      // overwrite the applied pick when it lands out of order.
      const readInFlight = sessionSettingsReadSeqRef.current > lastAppliedSettingsGenRef.current;
      const seq = ++sessionSettingsReadSeqRef.current;
      lastAppliedSettingsGenRef.current = seq;
      if (key) settingsKeyRef.current = key;
      // The patch's answer names the pin, not what chose it or the route
      // behind it. A read this drops was bringing those, so read them again,
      // now that the server holds the applied pick.
      if (key && readInFlight) void refreshSessionSettings(key);
      if (applied.cooldownWaitCleared) {
        setCooldownWait(null);
      }
      if ("modelOverride" in applied) {
        setModelOverride(applied.modelOverride ?? null);
        setSessionTemporaryFallback(null);
      }
      if ("thinkingLevel" in applied) setSessionThinkingLevel(applied.thinkingLevel ?? null);
      if ("thinkingLevelIsOverride" in applied) {
        setSessionThinkingLevelIsOverride(applied.thinkingLevelIsOverride ?? null);
      }
      if ("thinkingLevelSource" in applied) {
        setSessionThinkingLevelSource(applied.thinkingLevelSource ?? null);
      }
      if ("fastMode" in applied) setSessionFastMode(applied.fastMode ?? null);
    },
    [refreshSessionSettings],
  );

  // Re-read on every model-choice revision (gateway/modelCatalogRevision.ts:
  // reconnect, config hot-apply, routing-table change, cooldown), once the chat
  // has a session to read. A chat with no session yet has nothing stored; its
  // picker reads the route from ChatModelContext instead.
  useEffect(() => {
    if (!sessionKey) return;
    return subscribeModelCatalogRevision(() => {
      if (historyCursorRef.current === null || gateway.status !== "connected") return;
      void refreshSessionSettings(sessionKey);
    });
  }, [gateway, refreshSessionSettings, sessionKey]);

  // -------------------------------------------------------------------------
  // Layer 2: sessions.changed events -- independent signal for run lifecycle
  // -------------------------------------------------------------------------
  // The runtime broadcasts these to clients that called sessions.subscribe
  // (done in store.ts on connect). This catches run start/end even when the
  // agent event stream misses them (WS reconnect, late join, etc.).

  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("sessions.changed", (raw: unknown) => {
      const evt = raw as {
        sessionKey?: string;
        phase?: string;
        runId?: string;
        status?: string;
        reason?: string;
        thinkingLevel?: string;
        effectiveThinkingLevel?: string;
        thinkingLevelIsOverride?: boolean;
        fastMode?: boolean;
        error?: unknown;
        session?: { status?: string; error?: unknown };
        sessionActivity?: unknown;
        activity?: unknown;
      };
      if (evt.sessionKey !== sessionKey) return;
      const activity = normalizeSessionActivity(evt.sessionActivity ?? evt.activity);

      // A patch can come from another tab or an agent and set the chat's pool, and a reset drops it.
      if (evt.reason === "patch" || evt.reason === "reset" || evt.reason === "new") {
        noteChatPoolMayHaveChanged(sessionKey);
      }

      // Auto just pinned this chat's model, before its turn runs: read the pin
      // back now, so the picker shows the model the turn runs on.
      if (evt.reason === AUTO_MODEL_PINNED_REASON) {
        void refreshSessionSettings(sessionKey);
      }

      // Keep the composer's effort/fast chip in sync with server-side setting
      // changes (a patch from another tab, a typed /think, an agent switch).
      // The broadcast carries the raw entry values; the local patch response
      // remains the authoritative correction for changes made here.
      if (evt.reason === "patch") {
        const effectiveThinkingLevel =
          typeof evt.effectiveThinkingLevel === "string"
            ? evt.effectiveThinkingLevel
            : typeof evt.thinkingLevel === "string"
              ? evt.thinkingLevel
              : null;
        setSessionThinkingLevel(effectiveThinkingLevel);
        setSessionThinkingLevelIsOverride(
          typeof evt.thinkingLevelIsOverride === "boolean"
            ? evt.thinkingLevelIsOverride
            : typeof evt.thinkingLevel === "string"
              ? true
              : null,
        );
        setSessionFastMode(typeof evt.fastMode === "boolean" ? evt.fastMode : null);
        // A manual patch clears the runtime's fallback notice state (a model
        // switch resolves the mismatch); drop the local notice too and let the
        // next run/fetch re-assert it if the mismatch persists.
        setSessionModelFallback(null);
        // The broadcast's `model` is the session's last run model, not its
        // pin, and it carries no level source or route levels: read the rest
        // back so a switch made in another tab or by the agent reaches the
        // picker now rather than at the next full sync.
        void refreshSessionSettings(sessionKey);
      }

      chatDebug.log("ws", `sessions.changed:${evt.phase ?? "?"}`, { sessionKey, runId: evt.runId },
        `status=${evt.status ?? "?"} activity=${activity?.state ?? "?"}`);

      // A reset (`sessions.reset`: this chat's own "Start a new chat", or any
      // other client) archives the transcript and starts a new one under the
      // same key. Nothing else arrives to say so, since no run starts, so
      // reload the chat whole rather than wait for the next send to notice.
      if (evt.reason === "reset" || evt.reason === "new") {
        void doFetch();
      }

      // A run finished on a chat with no history cursor: the session did not
      // exist when this chat was opened (sessions.messages.open answered
      // sessionPending, or the initial fetch failed), so bounded delta repair
      // has nothing to anchor on and a pending send's durable echo may never
      // be observed. The run end proves the session exists; one full
      // reconcile seeds the cursor and retires acknowledged outbox rows. Run
      // end only -- a fetch at run start races the snapshot against the run
      // it reports on, and the live subscription already covers in-run rows.
      if (
        historyCursorRef.current === null &&
        (evt.phase === "end" || evt.phase === "error")
      ) {
        clearSessionNotFound(sessionKey);
        void doFetch();
      }

      if (evt.phase === "start" && evt.runId) {
        clearSessionNotFound(sessionKey);
        // A run started on our session -- enter streaming mode if we
        // don't already know about it (avoids double-triggering with
        // the agent lifecycle:start handler above).
        if (!isRunningRef.current || activeRunIdRef.current !== evt.runId) {
          // Skip if we already cancelled this run
          if (cancelledRunIdsRef.current.has(evt.runId)) return;

          clearAutoContinuationPending("session-start", sessionKey);
          resetStreamState();
          activeRunIdRef.current = evt.runId;
          queuedSendGraceUntilRef.current = 0;
          streamGenRef.current += 1;
          setCooldownWait(null);
          setIsRunning(true);
          // Inject empty streaming message so the thinking equalizer renders
          // while we wait for actual agent events to arrive.
          setStreamingMessage({
            role: "assistant",
            content: [],
            createdAt: new Date(),
          });
          chatDebug.log("state", "session-event-start", { sessionKey, runId: evt.runId },
            `gen=${streamGenRef.current}`);
        }
      }

      // Starts the record, never ends it, for the same reason as the history path above.
      if (activity?.compacting === true) {
        liveCompactionSeen(activity.compactionEpisodeId);
      }
      // The runtime accepts this tab's own `/compact` before it compacts, and a queued, active chat is how that
      // reads. It is not a reply being waited for: the card says what is happening, not a running turn.
      if (
        activity?.state === "queued" &&
        activity.active &&
        // A compaction is shown by its own card, never as a reply on its way.
        activity.compacting !== true &&
        !isRunningRef.current &&
        !isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, activity.activeRunId ?? evt.runId)
      ) {
        activeRunIdRef.current = null;
        queuedSendGraceUntilRef.current = 0;
        streamGenRef.current += 1;
        setCooldownWait(null);
        setIsRunning(true);
        // No run is tracked, so any overlay still up is an ended run's,
        // waiting for its end-of-run clear. The queued turn starts from a
        // fresh one: carried over, the finished reply drew again below the
        // message that was requeued (T-7c1e4a9d2b53).
        resetStreamState();
        setStreamingMessage({
          role: "assistant",
          content: [],
          createdAt: new Date(),
        });
        // The new generation discards the ended run's own repair, which may be
        // what brings its durable reply (a push can be dropped). Ask again
        // under this generation, so the reply the overlay stood for still lands.
        void syncTranscriptDelta("session-queued-after-end");
        chatDebug.log("state", "session-event-queued", { sessionKey, runId: evt.runId },
          `gen=${streamGenRef.current}`);
      }

      if (activity?.state === "tool_continuation" && activity.active && !isRunningRef.current) {
        const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
        markAutoContinuationPending({
          source: "history",
          kind: pending.kind,
          scheduledAt: pending.scheduledAt,
          expiresAt: pending.expiresAt,
          sessionKey,
        });
        activeRunIdRef.current = null;
        streamGenRef.current += 1;
        setCooldownWait(null);
        setIsRunning(true);
        setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
        chatDebug.log("state", "session-event-tool-continuation", { sessionKey, runId: evt.runId },
          `gen=${streamGenRef.current}`);
      }

      const authoritativeActivityEnd =
        activity?.state === "tool_continuation" ||
        activity?.state === "waiting_for_user" ||
        activity?.state === "failed" ||
        activity?.state === "stopped";
      if ((evt.phase === "end" || evt.phase === "error") && (isRunningRef.current || authoritativeActivityEnd)) {
        // Run ended -- only clear if it matches the run we're tracking
        // (or we have no tracked run, meaning we adopted via fetch).
        if (!activeRunIdRef.current || activeRunIdRef.current === evt.runId || authoritativeActivityEnd) {
          chatDebug.log("state", "session-event-end", { sessionKey, runId: evt.runId },
            `phase=${evt.phase}`);
          const failed =
            evt.phase === "error" ||
            evt.status === "failed" ||
            evt.session?.status === "failed" ||
            activity?.state === "failed";
          if (failed) {
            clearAutoContinuationPending("session-error", sessionKey);
          }
          const activityContinuationPending = !failed && activity?.state === "tool_continuation" && activity.active;
          if (activityContinuationPending) {
            const pending = activity.autoContinuationPending ?? { kind: "tools_load" };
            markAutoContinuationPending({
              source: "history",
              kind: pending.kind,
              scheduledAt: pending.scheduledAt,
              expiresAt: pending.expiresAt,
              sessionKey,
            });
          }
          const continuationPending = !failed && (
            activityContinuationPending ||
            Boolean(getActiveAutoContinuationPending()) ||
            hasToolsLoadContinuationCandidate(streamToolsRef.current)
          );
          if (!continuationPending) {
            queuedSendGraceUntilRef.current = 0;
          }
          activeRunIdRef.current = null;
          noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, evt.runId);
          if (continuationPending) {
            setCooldownWait(null);
            setIsRunning(true);
            setStreamingMessage((prev) => prev ?? buildStreamingMessage("", streamToolsRef.current));
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, "session-continuation-handoff");
            chatDebug.log("state", "session-ended-awaiting-continuation", { sessionKey, runId: evt.runId },
              "Keeping thread active for tools_load continuation");
          } else {
            setIsRunning(false);
            scheduleActivityReconcile(ACTIVITY_RECONCILE_DELAY_MS, `session-${evt.phase}`);
          }
          const gen = streamGenRef.current;
          void syncTranscriptDelta(`sessions-${evt.phase}`).then(() => {
            if (!isMountedRef.current) return;
            if (sessionKeyRef.current !== sessionKey) return;
            if (streamGenRef.current !== gen) return;
            if (continuationPending && getActiveAutoContinuationPending()) return;
            setStreamingMessage(null);
            resetStreamState();
          });
        }
      }
    });

    return unsub;
  }, [
    sessionKey,
    gateway,
    clearAutoContinuationPending,
    clearSessionNotFound,
    doFetch,
    getActiveAutoContinuationPending,
    liveCompactionSeen,
    markAutoContinuationPending,
    refreshSessionSettings,
    resetStreamState,
    scheduleActivityReconcile,
    setIsRunning,
    syncTranscriptDelta,
  ]);

  // Live server composer queue updates ("chat.queue") installed before the
  // passive initial-open effect subscribes so cross-device changes never slip
  // through the open gap (T-1214).
  useLayoutEffect(() => {
    if (!sessionKey) return;
    return gateway.on("chat.queue", (raw: unknown) => {
      const snapshot = normalizeQueueSnapshot(raw);
      if (!snapshot || snapshot.sessionKey !== sessionKey) return;
      applyServerQueueSnapshot(snapshot);
    });
  }, [applyServerQueueSnapshot, gateway, sessionKey]);

  // -------------------------------------------------------------------------
  // Instant abort teardown -- react to the runtime's "chat" state:"aborted"
  // broadcast the moment it arrives, instead of waiting for the run to unwind
  // into a lifecycle:end. Without this the spinner keeps "thinking" after an
  // abort (user Stop from another client, or a gateway-initiated stop) until
  // the slower lifecycle/sessions.changed signal lands.
  // -------------------------------------------------------------------------
  useEffect(() => {
    if (!sessionKey) return;

    const unsub = gateway.on("chat", (raw: unknown) => {
      const evt = raw as
        | {
            runId?: string;
            sessionKey?: string;
            state?: string;
            reason?: string;
            abortReason?: string;
          }
        | undefined;
      if (!evt) return;
      // A mid-run steer routing hint still triggers a bounded delta sync in
      // case the targeted session.message push was dropped.
      if (evt.state === "steered") {
        if (evt.sessionKey !== sessionKey || !evt.runId) return;
        chatDebug.log("ui", "steer-routed", { sessionKey, runId: evt.runId }, "awaiting durable row");
        void syncTranscriptDelta("steer-drained");
        return;
      }
      if (evt.state !== "aborted") return;
      if (evt.sessionKey !== sessionKey) return;
      // Only react to the run we're tracking (or react when we have none, to be
      // safe after a reconnect/late-join).
      if (activeRunIdRef.current && evt.runId && activeRunIdRef.current !== evt.runId) return;

      chatDebug.log("state", "chat-aborted", { sessionKey, runId: evt.runId },
        `reason=${evt.abortReason ?? "unknown"}`);

      // The page that pressed Stop has kept the reply already: one stop keeps one reply.
      const stoppedHere = evt.runId !== undefined && cancelledRunIdsRef.current.has(evt.runId);
      // Ignore any late agent events for this aborted run.
      if (evt.runId) cancelledRunIdsRef.current.add(evt.runId);

      // Stop processing immediately.
      if (animFrameRef.current) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      queuedSendGraceUntilRef.current = 0;
      clearAutoContinuationPending("chat-aborted", sessionKey);
      noteRunCleared(lastRunClearedAtRef, lastClearedRunRef, sessionKeyRef.current, evt.runId ?? activeRunIdRef.current);
      activeRunIdRef.current = null;
      setIsRunning(false);
      if (!stoppedHere) keepStoppedReply();
      setStreamingMessage(null);
      resetStreamState();

      // Reconcile with the authoritative transcript (pulls the persisted abort
      // notice / cleaned aborted message). Guard against a newer run starting.
      const gen = streamGenRef.current;
      void syncTranscriptDelta("chat-aborted").then(() => {
        if (!isMountedRef.current) return;
        if (sessionKeyRef.current !== sessionKey) return;
        if (streamGenRef.current !== gen) return;
        setStreamingMessage(null);
        resetStreamState();
      });
    });

    return unsub;
  }, [sessionKey, gateway, clearAutoContinuationPending, keepStoppedReply, resetStreamState, setIsRunning, syncTranscriptDelta]);

  // A message the runtime will never take as it stands goes back to the person
  // who wrote it: words return to the composer so nothing is lost.
  const handleInlineUserTurnRejection = useCallback((
    key: string,
    text: string,
    displayText: string | undefined,
    response: { error?: unknown; payload?: unknown },
  ): boolean => {
    if (!readInlineUserTurnRejection(response)) return false;
    if (sessionKeyRef.current === key) {
      const visibleText = displayText ?? extractAttachmentManifest(text).text;
      onInlineUserTurnRejectedRef.current?.(visibleText);
    }
    void syncTranscriptDelta("inline-user-turn-rejected");
    return true;
  }, [syncTranscriptDelta]);

  // The owner's door into a chat another instance started is shut when the
  // chat's agent is sandboxed. The runtime says so in a sentence before
  // queueing or writing anything: return the words to the composer and pass
  // the sentence to the caller.
  const handleHostedOwnerRefusal = useCallback((
    key: string,
    text: string,
    displayText: string | undefined,
    response: { error?: unknown; payload?: unknown },
  ): boolean => {
    const sentence = readHostedOwnerRefusal(response);
    if (!sentence) return false;
    if (sessionKeyRef.current === key) {
      const visibleText = displayText ?? extractAttachmentManifest(text).text;
      onInlineUserTurnRejectedRef.current?.(visibleText);
    }
    onHostedOwnerRefusedRef.current?.({ sessionKey: key, sentence });
    return true;
  }, []);

  const dropOptimisticSend = useCallback((id: string) => {
    if (!optimisticSendsRef.current.some((candidate) => candidate.id === id)) return;
    syncOptimisticSends(optimisticSendsRef.current.filter((candidate) => candidate.id !== id));
  }, [syncOptimisticSends]);

  // A message refused because the chat's stored settings are damaged: the card in the chat says so, so there is no
  // toast. The error is for the caller to throw, which puts the text and its files back in the composer.
  const damagedChatSendError = useCallback((key: string, error: unknown): SendPreAcceptError | null => {
    const refusal = readDamagedChatRefusal(error);
    if (!refusal) return null;
    noteDamagedChat(key, { replaceable: refusal.replaceable });
    return new SendPreAcceptError(refusal.message, error);
  }, [noteDamagedChat]);

  const handleDuplicateMessageId = useCallback((id: string, localVoiceJobIds: readonly string[]) => {
    dropOptimisticSend(id);
    deleteLocalVoiceJobIds(localVoiceJobIds);
    chatDebug.log("ui", "send-duplicate-already-delivered", {
      sessionKey: sessionKeyRef.current ?? undefined,
      runId: id,
    }, "Server refused duplicate message id; treating as already delivered");
    void syncTranscriptDelta("duplicate-message-id");
  }, [dropOptimisticSend, syncTranscriptDelta]);

  // Slash commands have no command layer on the `agent` runtime method, so we
  // route idle commands through `chat.send`: it intercepts the command
  // server-side and keeps the stored body raw (no injected timestamp).
  const sendSlashCommand = useCallback(async (params: {
    id: string;
    sessionKey: string;
    text: string;
    displayText?: string;
    attachments?: RpcAttachment[];
    sessionOverrides?: Record<string, unknown>;
    uiResponse?: UiResponseEnvelope;
    localVoiceJobIds: readonly string[];
  }): Promise<SendOutcome> => {
    const { id, sessionKey: key, text, displayText, sessionOverrides, uiResponse, localVoiceJobIds } = params;
    const attachments = params.attachments
      ?.filter((att) => att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/")))
      .map((att) => ({ mimeType: att.mimeType, content: att.content!, fileName: att.fileName }));

    const commandName = text.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    const isCompactCommand = isCompactionRequestText(text);
    setStreamingMessage(
      commandName === "/compact"
        ? null
        : buildStreamingMessage(`Running \`${commandName}\`…`, []),
    );
    let compactOutcome: "final" | "error" | "timeout" = "error";
    let applied: AppliedPicks | undefined;
    if (isCompactCommand) {
      compactSendInFlightRef.current = true;
      liveCompactionBegin();
    }

    try {
      const res = await gateway.request("chat.send", {
        sessionKey: key,
        message: text,
        idempotencyKey: id,
        ...(attachments?.length ? { attachments } : {}),
        ...(sessionOverrides ? { sessionOverrides } : {}),
        ...(uiResponse ? { uiResponse } : {}),
      });
      if (isCompactCommand) compactSendInFlightRef.current = false;
      if (!res.ok) {
        if (isDuplicateMessageIdError(res.error)) {
          handleDuplicateMessageId(id, localVoiceJobIds);
          return;
        }
        const damagedError = damagedChatSendError(key, res.error);
        if (damagedError) {
          dropOptimisticSend(id);
          throw damagedError;
        }
        if (responseHasPersistedChatFailure(res)) {
          void syncTranscriptDelta("slash-command-rejected");
          return "refused";
        }
        dropOptimisticSend(id);
        if (handleInlineUserTurnRejection(key, text, displayText, res)) {
          return "refused";
        }
        const message = permanentSendRejectionIssue(res.error) ?? recoverableSendToast(res.error);
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message, res.error);
      }
      deleteLocalVoiceJobIds(localVoiceJobIds);
      const runId = (res.payload as { runId?: string } | undefined)?.runId;
      if (!runId && isStopCommandAnswer(res.payload)) {
        dropOptimisticSend(id);
        return "refused";
      }
      if (!runId) {
        dropOptimisticSend(id);
        const message = recoverableSendToast("invalid response: no runId");
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message);
      }
      if (isCompactCommand) compactRunIdRef.current = runId;
      applied = readAppliedPicks(res.payload);
      compactOutcome = await new Promise<"final" | "error" | "timeout">((resolve) => {
        let settled = false;
        const settle = (outcome: "final" | "error" | "timeout") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsub();
          resolve(outcome);
        };
        const unsub = gateway.on("chat", (raw: unknown) => {
          const evt = raw as { runId?: string; state?: string } | undefined;
          if (
            evt?.runId === runId &&
            (evt.state === "final" || evt.state === "error" || evt.state === "aborted")
          ) {
            settle(evt.state === "final" ? "final" : "error");
          }
        });
        const timer = setTimeout(() => settle("timeout"), 120_000);
      });
    } catch (err) {
      if (err instanceof SendPreAcceptError) throw err;
      if (isDuplicateMessageIdError(err)) {
        handleDuplicateMessageId(id, localVoiceJobIds);
        return;
      }
      dropOptimisticSend(id);
      const message = permanentSendRejectionIssue(err) ?? recoverableSendToast(err);
      if (!uiResponse) toast.error(message);
      throw new SendPreAcceptError(message, err);
    } finally {
      setStreamingMessage(null);
      resetStreamState();
      queuedSendGraceUntilRef.current = 0;
      setIsRunning(false);
      const synced = syncTranscriptDelta("slash-command-complete");
      if (isCompactCommand) {
        compactSendInFlightRef.current = false;
        compactRunIdRef.current = null;
        void Promise.resolve(synced).then(
          () => liveCompactionSettle(compactOutcome),
          () => liveCompactionSettle(compactOutcome),
        );
      }
    }
    return applied;
  }, [
    damagedChatSendError,
    dropOptimisticSend,
    gateway,
    handleDuplicateMessageId,
    handleInlineUserTurnRejection,
    liveCompactionBegin,
    liveCompactionSettle,
    resetStreamState,
    setIsRunning,
    syncTranscriptDelta,
  ]);

  /**
   * Upload any local IndexedDB voice jobs to the agent workspace before handing
   * the message to the server. Returns the job IDs to delete ONLY after the
   * server accepts the send or enqueue so a pre-accept failure keeps the
   * recording recoverable in IndexedDB.
   */
  const prepareVoiceMediaAttachments = useCallback(async (
    key: string,
    text: string,
    attachments: RpcAttachment[] | undefined,
  ): Promise<{
    text: string;
    attachments: RpcAttachment[] | undefined;
    localVoiceJobIds: string[];
  }> => {
    const localAttachments = attachments?.filter(
      (attachment) => attachment.origin === "voice-recorder" && attachment.localVoiceJobId,
    ) ?? [];
    if (localAttachments.length === 0) {
      return { text, attachments, localVoiceJobIds: [] };
    }
    const uploadAgentId = options?.uploadAgentId ?? options?.agentId;
    if (!uploadAgentId) {
      throw new Error("This voice note has no destination agent yet. It is still saved in the recorder.");
    }

    const store = getVoiceMediaStore();
    await store.open();
    const completedJobIds: string[] = [];
    const preparedAttachments: RpcAttachment[] = [];

    for (const attachment of attachments ?? []) {
      const jobId = attachment.localVoiceJobId;
      if (!jobId || attachment.origin !== "voice-recorder") {
        preparedAttachments.push(attachment);
        continue;
      }

      const job = await store.getJob(jobId);
      if (!job) {
        if (attachment.workspaceId && attachment.path) {
          const { localVoiceJobId: _discarded, ...workspaceAttachment } = attachment;
          preparedAttachments.push(workspaceAttachment);
          continue;
        }
        throw new Error("This saved voice note could not be opened. It has not been sent.");
      }
      if (job.sessionKey !== key) {
        throw new Error(
          "This saved voice note belongs to another chat. It remains saved there and was not sent.",
        );
      }

      let ref: ChatAttachmentRef | undefined = job.workspaceRef;
      if (!ref) {
        const blob = await store.reconstructBlob(jobId);
        const mimeType = job.mimeType || attachment.mimeType || "audio/webm";
        const ext = mimeType.includes("mp4") ? "m4a" : "webm";
        const fileName = job.fileName
          ?? attachment.fileName
          ?? `recording-${new Date(job.createdAt).toISOString().replace(/[:.]/g, "-")}.${ext}`;
        const checkpoint = job.uploadCheckpoint as ChatAttachmentUploadCheckpoint | undefined;
        ref = await uploadChatAttachment(gateway, uploadAgentId, {
          fileName,
          mimeType,
          file: blob,
          now: new Date(job.createdAt),
          checkpoint,
          preserveSessionOnAbort: true,
          onCheckpoint: async (nextCheckpoint) => {
            await store.checkpointJob(jobId, {
              status: "uploading",
              uploadCheckpoint: {
                uploadId: nextCheckpoint.uploadId,
                workspaceId: nextCheckpoint.workspaceId,
                path: nextCheckpoint.path,
                receivedBytes: nextCheckpoint.receivedBytes,
                totalBytes: nextCheckpoint.totalBytes,
              },
            });
          },
        });
        ref = { ...ref, origin: "voice-recorder" };
        // Keep the durable job recoverable ("ready") with its cached workspace
        // reference until the server accepts the send/enqueue and deletes it.
        // Marking "uploaded" before server acceptance drops the recording from
        // useAudioRecorder recovery across reloads if chat.queue.enqueue fails.
        await store.checkpointJob(jobId, {
          status: "ready",
          uploadCheckpoint: null,
          workspaceRef: ref,
        });
      }

      const { localVoiceJobId: _discarded, ...rest } = attachment;
      preparedAttachments.push({
        ...rest,
        mimeType: ref.mimeType,
        fileName: ref.fileName,
        workspaceId: ref.workspaceId,
        path: ref.path,
        size: ref.size,
        content: undefined,
        url: undefined,
        origin: "voice-recorder",
      });
      completedJobIds.push(jobId);
    }

    const manifestRefs = buildAttachmentManifestRefs(preparedAttachments);
    const baseText = extractAttachmentManifest(text).text;
    return {
      text: appendAttachmentManifest(baseText, manifestRefs),
      attachments: preparedAttachments,
      localVoiceJobIds: completedJobIds,
    };
  }, [gateway, options?.agentId, options?.uploadAgentId]);

  const refreshA2aReplyWindow = useCallback(async (key: string) => {
    try {
      const res = await gateway.request("chat.activity", { sessionKey: key });
      if (!res.ok || key !== sessionKeyRef.current) return;
      setA2aRepliesAllowedUntil(readA2aRepliesAllowedUntil(
        (res.payload as { a2aRepliesAllowedUntil?: unknown } | undefined)?.a2aRepliesAllowedUntil,
      ));
    } catch {
      // Best-effort refresh; next open or sync carries it.
    }
  }, [gateway]);

  const sendToRemoteAgent = useCallback(async (params: {
    id: string;
    sessionKey: string;
    text: string;
    uiResponse?: UiResponseEnvelope;
    localVoiceJobIds: readonly string[];
  }) => {
    const { id, sessionKey: key, text, uiResponse, localVoiceJobIds } = params;
    try {
      const res = await gateway.request("chat.send", {
        sessionKey: key,
        message: text,
        idempotencyKey: id,
        ...(uiResponse ? { uiResponse } : {}),
      });
      if (!res.ok) {
        if (isDuplicateMessageIdError(res.error)) {
          handleDuplicateMessageId(id, localVoiceJobIds);
          return;
        }
        dropOptimisticSend(id);
        const damagedError = damagedChatSendError(key, res.error);
        if (damagedError) throw damagedError;
        const message = stringifyRunError(res.error, "") || recoverableSendToast(res.error);
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message, res.error);
      }
      deleteLocalVoiceJobIds(localVoiceJobIds);
      if ((res.payload as { status?: string } | undefined)?.status !== "started") {
        dropOptimisticSend(id);
        return;
      }
      void syncTranscriptDelta("remote-send-accepted");
      void refreshA2aReplyWindow(key);
    } catch (error) {
      if (error instanceof SendPreAcceptError) throw error;
      if (isDuplicateMessageIdError(error)) {
        handleDuplicateMessageId(id, localVoiceJobIds);
        return;
      }
      dropOptimisticSend(id);
      const message = permanentSendRejectionIssue(error) ?? recoverableSendToast(error);
      if (!uiResponse) toast.error(message);
      throw new SendPreAcceptError(message, error);
    }
  }, [damagedChatSendError, dropOptimisticSend, gateway, handleDuplicateMessageId, refreshA2aReplyWindow, syncTranscriptDelta]);

  const sendIdleAgentMessage = useCallback(async (params: {
    id: string;
    sessionKey: string;
    text: string;
    displayText?: string;
    extraSystemPrompt?: string;
    attachments?: RpcAttachment[];
    sessionOverrides?: Record<string, unknown>;
    uiResponse?: UiResponseEnvelope;
    typedInComposer?: boolean;
    localVoiceJobIds: readonly string[];
  }): Promise<SendOutcome> => {
    const {
      id,
      sessionKey: key,
      text,
      displayText,
      extraSystemPrompt,
      attachments,
      sessionOverrides,
      uiResponse,
      typedInComposer,
      localVoiceJobIds,
    } = params;
    const sendGen = ++streamGenRef.current;
    queuedSendGraceUntilRef.current = Date.now() + QUEUED_SEND_GRACE_MS;
    setCooldownWait(null);
    setIsRunning(true);
    resetStreamState();
    setStreamingMessage({ role: "assistant", content: [], createdAt: new Date() });

    const settleFailedSend = () => {
      if (streamGenRef.current !== sendGen) return;
      queuedSendGraceUntilRef.current = 0;
      activeRunIdRef.current = null;
      setIsRunning(false);
      setStreamingMessage(null);
      resetStreamState();
    };

    try {
      // Forward only inline bytes and voice-recorder workspace references (which
      // the runtime transcribes on arrival). Plain workspace images and paperclip
      // audio stay in the message text manifest so their bytes are never sent
      // inline and paperclip audio is never transcribed uninvited.
      const gatewayAttachments = attachments
        ?.filter((att) =>
          (att.content && (att.mimeType.startsWith("image/") || att.mimeType.startsWith("audio/"))) ||
          (att.mimeType.startsWith("audio/") &&
            att.origin === "voice-recorder" &&
            att.workspaceId &&
            att.path),
        )
        .map(toGatewayAttachment);

      const res = await gateway.request("agent", {
        message: text,
        agentId: options?.agentId || undefined,
        sessionKey: key,
        ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
        ...(gatewayAttachments?.length ? { attachments: gatewayAttachments } : {}),
        ...(sessionOverrides ? { sessionOverrides } : {}),
        ...(uiResponse ? { uiResponse } : {}),
        // Said only of a message with a share's link, where the runtime reads it: an older runtime refuses a
        // parameter it does not know. And only when the person pasted the link, not when something put it there.
        ...(typedInComposer && pastedEveryShareLink(text) ? { typedInComposer: true } : {}),
        idempotencyKey: id,
      });

      if (!res.ok) {
        settleFailedSend();
        if (isDuplicateMessageIdError(res.error)) {
          handleDuplicateMessageId(id, localVoiceJobIds);
          return;
        }
        const damagedError = damagedChatSendError(key, res.error);
        // A card's press has no text to put back; it is answered on the card, below.
        if (damagedError && !uiResponse) {
          dropOptimisticSend(id);
          throw damagedError;
        }
        if (responseHasPersistedChatFailure(res)) {
          void syncTranscriptDelta("agent-send-rejected");
          return "refused";
        }
        dropOptimisticSend(id);
        if (uiResponse) {
          reportPressOutcome(uiResponse.idempotencyKey, {
            ok: false,
            reason: pressRefusalReason(res.error),
            code: pressRefusalCode(res.error),
          });
          return;
        }
        if (handleInlineUserTurnRejection(key, text, displayText, res)) {
          return "refused";
        }
        const message = permanentSendRejectionIssue(res.error) ?? recoverableSendToast(res.error);
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message, res.error);
      }

      deleteLocalVoiceJobIds(localVoiceJobIds);
      const payload = res.payload as {
        runId?: string;
        status?: string;
        queue?: unknown;
      } | undefined;
      if (payload?.status === "queued") {
        // Another device or turn started right as this idle send arrived; the
        // server placed it on the composer queue and owns display from here.
        dropOptimisticSend(id);
        const snapshot = normalizeQueueSnapshot(payload.queue, key);
        if (snapshot) applyServerQueueSnapshot(snapshot);
        if (uiResponse) reportPressOutcome(uiResponse.idempotencyKey, { ok: true });
        return;
      }

      activeRunIdRef.current = payload?.runId ?? null;
      if (uiResponse) reportPressOutcome(uiResponse.idempotencyKey, { ok: true });
      chatDebug.log(
        "ui",
        "send-response",
        {
          sessionKey: key,
          runId: activeRunIdRef.current ?? undefined,
          data: { clientId: id, transport: "agent", ok: res.ok },
        },
        `runId=${activeRunIdRef.current ?? "none"}`,
      );

      if (!activeRunIdRef.current && isStopCommandAnswer(res.payload)) {
        dropOptimisticSend(id);
        settleFailedSend();
        return "refused";
      }
      if (!activeRunIdRef.current) {
        dropOptimisticSend(id);
        settleFailedSend();
        const message = recoverableSendToast("invalid response: no runId");
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message);
      }
      return readAppliedPicks(payload);
    } catch (err) {
      if (err instanceof SendPreAcceptError) throw err;
      settleFailedSend();
      if (isDuplicateMessageIdError(err)) {
        handleDuplicateMessageId(id, localVoiceJobIds);
        return;
      }
      dropOptimisticSend(id);
      const message = permanentSendRejectionIssue(err) ?? recoverableSendToast(err);
      if (!uiResponse) toast.error(message);
      throw new SendPreAcceptError(message, err);
    }
  }, [
    applyServerQueueSnapshot,
    damagedChatSendError,
    dropOptimisticSend,
    gateway,
    handleDuplicateMessageId,
    handleInlineUserTurnRejection,
    options?.agentId,
    resetStreamState,
    setIsRunning,
    syncTranscriptDelta,
  ]);

  const enqueueServerMessage = useCallback(async (params: {
    id: string;
    sessionKey: string;
    text: string;
    displayText?: string;
    extraSystemPrompt?: string;
    attachments?: RpcAttachment[];
    sessionOverrides?: Record<string, unknown>;
    uiResponse?: UiResponseEnvelope;
    localVoiceJobIds: readonly string[];
  }): Promise<SendOutcome> => {
    const {
      id,
      sessionKey: key,
      text,
      displayText,
      extraSystemPrompt,
      attachments,
      sessionOverrides,
      uiResponse,
      localVoiceJobIds,
    } = params;
    try {
      const gatewayAttachments = queueGatewayAttachments(attachments);
      let queueOverrides: Record<string, unknown> | undefined;
      if (sessionOverrides) {
        const rest = { ...sessionOverrides };
        // `chat.queue.enqueue` rejects `runOn` (session-overrides.ts); never forward it on the queue path.
        delete rest.runOn;
        if (Object.keys(rest).length > 0) queueOverrides = rest;
      }
      const res = await gateway.request("chat.queue.enqueue", {
        sessionKey: key,
        idempotencyKey: id,
        kind: "message",
        text,
        ...(displayText ? { displayText } : {}),
        ...(gatewayAttachments.length ? { attachments: gatewayAttachments } : {}),
        ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
        ...(queueOverrides ? { sessionOverrides: queueOverrides } : {}),
        ...(uiResponse ? { uiResponse } : {}),
      });
      if (!res.ok) {
        const damagedError = damagedChatSendError(key, res.error);
        if (damagedError && !uiResponse) throw damagedError;
        if (isDuplicateMessageIdError(res.error)) {
          handleDuplicateMessageId(id, localVoiceJobIds);
          return;
        }
        if (uiResponse) {
          reportPressOutcome(uiResponse.idempotencyKey, {
            ok: false,
            reason: pressRefusalReason(res.error),
            code: pressRefusalCode(res.error),
          });
          return;
        }
        if (handleInlineUserTurnRejection(key, text, displayText, res)) {
          return "refused";
        }
        if (hostedChatRef.current && handleHostedOwnerRefusal(key, text, displayText, res)) {
          return "refused";
        }
        const message = permanentSendRejectionIssue(res.error) ?? recoverableSendToast(res.error);
        if (!uiResponse) toast.error(message);
        throw new SendPreAcceptError(message, res.error);
      }

      deleteLocalVoiceJobIds(localVoiceJobIds);
      const payload = res.payload as {
        stopped?: boolean;
        queue?: unknown;
      } | undefined;
      const snapshot = normalizeQueueSnapshot(payload?.queue, key);
      if (snapshot) applyServerQueueSnapshot(snapshot);
      if (uiResponse) reportPressOutcome(uiResponse.idempotencyKey, { ok: true });
      chatDebug.log(
        "ui",
        payload?.stopped ? "server-queue-stop-command" : "server-queue-enqueued",
        { sessionKey: key, runId: id, data: { clientId: id, revision: snapshot?.revision } },
        payload?.stopped ? "stopped active run" : `queued (rev=${snapshot?.revision ?? "?"})`,
      );
    } catch (error) {
      if (error instanceof SendPreAcceptError) throw error;
      if (isDuplicateMessageIdError(error)) {
        handleDuplicateMessageId(id, localVoiceJobIds);
        return;
      }
      const message = permanentSendRejectionIssue(error) ?? recoverableSendToast(error);
      if (!uiResponse) toast.error(message);
      throw new SendPreAcceptError(message, error);
    }
  }, [
    applyServerQueueSnapshot,
    damagedChatSendError,
    gateway,
    handleDuplicateMessageId,
    handleHostedOwnerRefusal,
    handleInlineUserTurnRejection,
  ]);

  const cancelRunCore = useCallback(async () => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const runId = activeRunIdRef.current;
    if (runId) cancelledRunIdsRef.current.add(runId);
    queuedSendGraceUntilRef.current = 0;
    clearAutoContinuationPending("cancel-run", key);
    setCooldownWait(null);
    setIsRunning(false);
    activeRunIdRef.current = null;
    if (remoteAgentRef.current) setA2aRepliesAllowedUntil(null);
    streamGenRef.current += 1;
    const gen = streamGenRef.current;
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    keepStoppedReply();
    setStreamingMessage(null);
    resetStreamState();
    await gateway.request("chat.abort", runId ? { sessionKey: key, runId } : { sessionKey: key });
    if (streamGenRef.current === gen) {
      void syncTranscriptDelta("local-abort-complete");
    }
  }, [gateway, clearAutoContinuationPending, keepStoppedReply, setIsRunning, resetStreamState, syncTranscriptDelta]);

  const sendMessage = useCallback(async (
    text: string,
    extraSystemPrompt?: string,
    attachments?: RpcAttachment[],
    displayText?: string,
    sendOptions?: SendMessageOptions,
  ): Promise<SendOutcome> => {
    const key = sessionKeyRef.current;
    if (!key || (!text.trim() && !attachments?.length)) return;
    clearSessionNotFound(key);

    const clientId = crypto.randomUUID();
    const initialVoiceJobIds = (attachments ?? [])
      .map((attachment) => attachment.origin === "voice-recorder" ? attachment.localVoiceJobId : undefined)
      .filter((jobId): jobId is string => Boolean(jobId));
    for (const jobId of initialVoiceJobIds) {
      markVoiceJobUploadInFlight(key, jobId);
    }

    try {
      const prepared = await prepareVoiceMediaAttachments(key, text, attachments);
      const preparedText = prepared.text;
      const preparedAttachments = prepared.attachments;
      const localVoiceJobIds = prepared.localVoiceJobIds;

      const makeTimelinePreview = (): OptimisticIdleSend => {
        const preview = sendOptions?.suppressPreview
          ? undefined
          : buildOptimisticUserMessage(
              clientId,
              displayText ?? preparedText,
              preparedAttachments,
              sendOptions?.uiResponse,
            );
        const previewAfterSeq = Math.max(
          historyCursorRef.current?.latestSeq ?? 0,
          lastPushedTranscriptSeqRef.current,
          maxTranscriptSeqAcross(serverMessagesRef.current),
        );
        const previewPredecessor = serverMessagesRef.current.at(-1) ?? olderMessagesRef.current.at(-1);
        return {
          id: clientId,
          sessionKey: key,
          text: preparedText,
          preview,
          previewAfterSeq,
          previewAfterMessageId: previewPredecessor?.messageId,
          previewStartsTimeline: !previewPredecessor ? true : undefined,
          previewAnchorPending: historyCursorRef.current === null ? true : undefined,
          previewBelowStopped: stoppedRepliesRef.current.at(-1),
        };
      };

      if (remoteAgentRef.current) {
        const optimistic = makeTimelinePreview();
        syncOptimisticSends([...optimisticSendsRef.current, optimistic]);
        await sendToRemoteAgent({
          id: clientId,
          sessionKey: key,
          text: preparedText,
          uiResponse: sendOptions?.uiResponse,
          localVoiceJobIds,
        });
        return;
      }

      const queueState = composerQueueRef.current;
      const durableReferenceSend = isDurableAttachmentReferenceSend(preparedAttachments);
      const rawRunOn = sendOptions?.sessionOverrides?.runOn;
      const startRunOn =
        typeof rawRunOn === "string" && rawRunOn.trim().length > 0 && rawRunOn.trim() !== "auto"
          ? rawRunOn.trim()
          : undefined;
      // `chat.queue.enqueue` (and `agent.ts` when the queue is paused or has pending items)
      // rejects `sessionOverrides.runOn`. Only an idle first-message durable voice note
      // (`durableReferenceSend`) bypasses the queue to `agent`; every other queued or hosted
      // state keeps `useServerQueue` and refuses `startRunOn` cleanly before enqueueing.
      const useServerQueue =
        isRunningRef.current ||
        liveCompactionOnRef.current ||
        Boolean(getActiveAutoContinuationPending()) ||
        // A card's answer has nothing to wait for in a paused queue that is empty (Discard leaves it so).
        (queueState.paused && !sendOptions?.uiResponse) ||
        queueState.items.length > 0 ||
        // An earlier send is still on its way to the queue: this one goes behind it, not around it.
        serverEnqueueTailsRef.current.has(key) ||
        hostedChatRef.current ||
        (durableReferenceSend && !startRunOn);

      if (useServerQueue) {
        if (startRunOn) {
          const message = "Start-time Run on cannot be used on a hosted or queued chat.";
          toast.error(message);
          throw new SendPreAcceptError(message);
        }
        // Shown as a queue row at once, in the same task as the composer empties, until the server's own row takes
        // its place. A typed stop is answered without a row, so it gets none here either.
        const gatewayAttachments = queueGatewayAttachments(preparedAttachments);
        const isTypedStop = gatewayAttachments.length === 0 && isStopCommandText(preparedText);
        if (!sendOptions?.suppressPreview && !isTypedStop) {
          syncOptimisticSends([
            ...optimisticSendsRef.current,
            {
              id: clientId,
              sessionKey: key,
              text: preparedText,
              queueItem: pendingQueueItemOf({
                id: clientId,
                text: preparedText,
                displayText,
                attachments: gatewayAttachments,
              }),
            },
          ]);
        }
        // One chat's enqueues go one after another: the gateway runs a socket's requests side by side, so two
        // quick sends could otherwise be stored in the other order.
        const tails = serverEnqueueTailsRef.current;
        const enqueued = (tails.get(key) ?? Promise.resolve()).then(() => enqueueServerMessage({
          id: clientId,
          sessionKey: key,
          text: preparedText,
          displayText,
          extraSystemPrompt,
          attachments: preparedAttachments,
          sessionOverrides: sendOptions?.sessionOverrides,
          uiResponse: sendOptions?.uiResponse,
          localVoiceJobIds,
        }));
        const tail = enqueued.then(() => undefined, () => undefined);
        tails.set(key, tail);
        void tail.then(() => {
          if (tails.get(key) === tail) tails.delete(key);
        });
        try {
          return await enqueued;
        } finally {
          // Listed by the server by now, or refused (the draft goes back to the composer): either way, done here.
          dropOptimisticSend(clientId);
        }
      }

      const optimistic = makeTimelinePreview();
      syncOptimisticSends([...optimisticSendsRef.current, optimistic]);

      if (preparedText.trimStart().startsWith("/")) {
        return await sendSlashCommand({
          id: clientId,
          sessionKey: key,
          text: preparedText,
          displayText,
          attachments: preparedAttachments,
          sessionOverrides: sendOptions?.sessionOverrides,
          uiResponse: sendOptions?.uiResponse,
          localVoiceJobIds,
        });
      }

      return await sendIdleAgentMessage({
        id: clientId,
        sessionKey: key,
        text: preparedText,
        displayText,
        extraSystemPrompt,
        attachments: preparedAttachments,
        sessionOverrides: sendOptions?.sessionOverrides,
        uiResponse: sendOptions?.uiResponse,
        typedInComposer: sendOptions?.typedInComposer,
        localVoiceJobIds,
      });
    } finally {
      for (const jobId of initialVoiceJobIds) {
        clearVoiceJobUploadInFlight(key, jobId);
      }
    }
  }, [
    clearSessionNotFound,
    dropOptimisticSend,
    enqueueServerMessage,
    getActiveAutoContinuationPending,
    prepareVoiceMediaAttachments,
    sendIdleAgentMessage,
    sendSlashCommand,
    sendToRemoteAgent,
    syncOptimisticSends,
  ]);

  const settingsChangeMustQueue = useCallback((): "settings" | "first-message" | null => {
    const key = sessionKeyRef.current;
    if (!key) return null;
    const { items } = composerQueueRef.current;
    if (items.some((item) => item.kind === "session-settings")) return "settings";
    const onItsWay =
      isRunningRef.current ||
      serverEnqueueTailsRef.current.has(key) ||
      items.some((item) => item.kind === "message");
    return onItsWay && !cooldownWait && !chatHasTakenAMessage(serverMessagesRef.current) ? "first-message" : null;
  }, [cooldownWait]);

  const enqueueSessionSettingsChange = useCallback((
    rawPatch: Record<string, unknown>,
    sessionKey?: string,
  ): false | Promise<boolean> => {
    const key = sessionKey ?? sessionKeyRef.current;
    if (!key || Object.keys(rawPatch).length === 0) return false;
    const { patch, unsetFields } = splitSessionSettingsPatch(rawPatch);
    if (Object.keys(patch).length === 0 && unsetFields.length === 0) return false;
    const send = async (): Promise<boolean> => {
      const failed = "Couldn’t queue the settings change. Please try again.";
      try {
        const res = await gateway.request("chat.queue.enqueue", {
          sessionKey: key,
          idempotencyKey: crypto.randomUUID(),
          kind: "session-settings",
          patch,
          ...(unsetFields.length > 0 ? { unsetFields } : {}),
        });
        if (!res.ok) {
          toast.error((res.error as { message?: string } | undefined)?.message ?? failed);
          return false;
        }
        const snapshot = normalizeQueueSnapshot((res.payload as { queue?: unknown } | undefined)?.queue, key);
        if (snapshot && isMountedRef.current && sessionKeyRef.current === key) applyServerQueueSnapshot(snapshot);
        return true;
      } catch {
        toast.error(failed);
        return false;
      }
    };
    const tails = serverEnqueueTailsRef.current;
    const taken: Promise<boolean> = (tails.get(key) ?? Promise.resolve()).then(send).then((ok) => {
      if (tails.get(key) === tail) tails.delete(key);
      return ok;
    });
    const tail = taken.then(() => undefined);
    tails.set(key, tail);
    return taken;
  }, [applyServerQueueSnapshot, gateway]);

  const cancelSessionSettingsChange = useCallback((): boolean => {
    const key = sessionKeyRef.current;
    if (!key) return false;
    const pending = composerQueueRef.current.items.find(
      (item) => item.kind === "session-settings" && item.state !== "applying",
    );
    if (!pending) return false;
    void gateway.request("chat.queue.remove", {
      sessionKey: key,
      idempotencyKey: pending.idempotencyKey,
    }).then((res) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key || !res.ok) return;
      const snapshot = normalizeQueueSnapshot(
        (res.payload as { queue?: unknown } | undefined)?.queue,
        key,
      );
      if (snapshot) applyServerQueueSnapshot(snapshot);
    }).catch(() => {
      toast.error("Couldn’t remove the queued model change. Please try again.");
    });
    return true;
  }, [applyServerQueueSnapshot, gateway]);

  const removeQueuedMessage = useCallback((id: string) => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const item = composerQueueRef.current.items.find(
      (candidate) => candidate.idempotencyKey === id,
    );
    if (!item || item.agentRead) return;
    void gateway.request("chat.queue.remove", {
      sessionKey: key,
      idempotencyKey: id,
    }).then((response) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key) return;
      const payload = response.payload as {
        cancelled?: boolean;
        reason?: string;
        removedKind?: string;
        queue?: unknown;
      } | undefined;
      const snapshot = normalizeQueueSnapshot(payload?.queue, key);
      if (snapshot) applyServerQueueSnapshot(snapshot);
      if (response.ok && payload?.cancelled === true) {
        if (editingQueuedIdRef.current === id) setEditingQueuedId(null);
        if (item.kind === "message") {
          toast.success("Message removed. The agent never saw it.");
        }
        return;
      }
      const reason = response.ok ? payload?.reason : undefined;
      if (reason === "read" || reason === "processed") {
        if (!snapshot) {
          const current = composerQueueRef.current;
          const patched: QueueSnapshot = {
            ...current,
            items: current.items.map((candidate) =>
              candidate.idempotencyKey === id
                ? { ...candidate, state: "read", agentRead: true, cancellable: false, editable: false }
                : candidate,
            ),
          };
          composerQueueRef.current = patched;
          setComposerQueue(patched);
        }
        toast.error("The agent has already read this message, so it can’t be removed.");
        return;
      }
      if (reason === "stopping") {
        toast.error("The reply is stopping. If the agent hadn’t read this message yet, it goes next.");
        return;
      }
      if (!response.ok) {
        toast.error("Couldn’t remove this message. Please try again.");
        return;
      }
      toast.error("This message has already started, so it can’t be removed.");
    }).catch(() => {
      toast.error("Couldn’t remove this message. Please try again.");
    });
  }, [applyServerQueueSnapshot, gateway, setEditingQueuedId]);

  const updateQueuedMessage = useCallback(async (
    id: string,
    text: string,
    displayText?: string,
  ): Promise<boolean> => {
    const key = sessionKeyRef.current;
    if (!key || !id) return false;
    const existing = composerQueueRef.current.items.find(
      (candidate) => candidate.idempotencyKey === id && candidate.kind === "message",
    );
    const existingManifest = existing?.text
      ? extractAttachmentManifest(existing.text).attachments
      : [];
    const nextText =
      existingManifest.length > 0 && extractAttachmentManifest(text).attachments.length === 0
        ? appendAttachmentManifest(text, existingManifest)
        : text;
    try {
      const res = await gateway.request("chat.queue.edit", {
        sessionKey: key,
        idempotencyKey: id,
        text: nextText,
        ...(displayText ? { displayText } : {}),
      });
      if (!isMountedRef.current || sessionKeyRef.current !== key) return false;
      const payload = res.payload as {
        ok?: boolean;
        reason?: string;
        queue?: unknown;
      } | undefined;
      const snapshot = normalizeQueueSnapshot(payload?.queue, key);
      if (snapshot) applyServerQueueSnapshot(snapshot);
      if (res.ok && payload?.ok === true) {
        return true;
      }
      const reason = res.ok ? payload?.reason : undefined;
      if (reason === "read") {
        toast.error("The agent has already read this message, so it can’t be edited.");
      } else if (reason === "started" || reason === "processed") {
        toast.error("This message has already started, so it can’t be edited.");
      } else {
        toast.error("Couldn’t update this queued message.");
      }
      return false;
    } catch {
      toast.error("Couldn’t update this queued message.");
      return false;
    }
  }, [applyServerQueueSnapshot, gateway]);

  const moveQueuedMessage = useCallback((id: string, targetId: string) => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const orderedIds = computeReorderedQueueIds(composerQueueRef.current.items, id, targetId);
    if (!orderedIds) return;
    void gateway.request("chat.queue.reorder", {
      sessionKey: key,
      orderedIds,
    }).then((res) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key || !res.ok) return;
      const snapshot = normalizeQueueSnapshot(
        (res.payload as { queue?: unknown } | undefined)?.queue,
        key,
      );
      if (snapshot) applyServerQueueSnapshot(snapshot);
    }).catch(() => {
      toast.error("Couldn’t reorder the queue. Please try again.");
    });
  }, [applyServerQueueSnapshot, gateway]);

  const clearQueuedMessages = useCallback(() => {
    const key = sessionKeyRef.current;
    if (!key) return;
    void gateway.request("chat.queue.clear", { sessionKey: key }).then((res) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key || !res.ok) return;
      const snapshot = normalizeQueueSnapshot(
        (res.payload as { queue?: unknown } | undefined)?.queue,
        key,
      );
      if (snapshot) applyServerQueueSnapshot(snapshot);
      setEditingQueuedId(null);
    }).catch(() => {
      toast.error("Couldn’t clear the queue. Please try again.");
    });
  }, [applyServerQueueSnapshot, gateway, setEditingQueuedId]);

  const startEditingQueued = useCallback((id: string) => {
    const item = composerQueueRef.current.items.find(
      (candidate) => candidate.idempotencyKey === id,
    );
    if (!item || item.kind !== "message" || !item.editable) return;
    setEditingQueuedId(id);
  }, [setEditingQueuedId]);

  const stopEditingQueued = useCallback(() => {
    setEditingQueuedId(null);
  }, [setEditingQueuedId]);

  const pauseQueue = useCallback(() => {
    const key = sessionKeyRef.current;
    if (!key) return;
    void gateway.request("chat.queue.pause", { sessionKey: key }).then((res) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key || !res.ok) return;
      const snapshot = normalizeQueueSnapshot(
        (res.payload as { queue?: unknown } | undefined)?.queue,
        key,
      );
      if (snapshot) applyServerQueueSnapshot(snapshot);
    }).catch(() => {
      toast.error("Couldn’t pause the queue. Please try again.");
    });
  }, [applyServerQueueSnapshot, gateway]);

  const resumeQueue = useCallback((id?: string) => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const idempotencyKey = typeof id === "string" && id.trim() ? id.trim() : undefined;
    void gateway.request(
      "chat.queue.resume",
      idempotencyKey ? { sessionKey: key, idempotencyKey } : { sessionKey: key },
    ).then((res) => {
      if (!isMountedRef.current || sessionKeyRef.current !== key) return;
      if (!res.ok) {
        const message =
          typeof res.error?.message === "string" && res.error.message.trim()
            ? res.error.message.trim()
            : "Couldn’t resume the queue. Please try again.";
        toast.error(message);
        return;
      }
      if (!idempotencyKey) setCooldownWait(null);
      const snapshot = normalizeQueueSnapshot(
        (res.payload as { queue?: unknown } | undefined)?.queue,
        key,
      );
      if (snapshot) applyServerQueueSnapshot(snapshot);
    }).catch(() => {
      toast.error("Couldn’t resume the queue. Please try again.");
    });
  }, [applyServerQueueSnapshot, gateway]);
  // -------------------------------------------------------------------------
  // Combined output
  // -------------------------------------------------------------------------

  // Strip artifact blocks from completed server messages so raw
  // :::artifact{...}::: directives don't show in chat history.
  // Uses the pure stripAssistantText callback (no side effects) so it's
  // safe to call inside useMemo during the render phase.
  const stripRef = useRef(options?.stripAssistantText);
  stripRef.current = options?.stripAssistantText;

  const transformedServer = useMemo(() => {
    // Add render-only older and explicit navigation pages; poll/stream still
    // operate solely on serverMessages.
    const base = combineHistoryWindows(olderMessages, navigationMessages, serverMessages);
    const strip = stripRef.current;
    if (!strip) return base;
    // Return `base` itself when the transform changed nothing. `map` always
    // allocates, and a new array here is a new array for every memo below it:
    // the timeline, the merge, the render window and the whole conversion to
    // thread messages. Keeping the reference makes a re-run of this memo cost
    // nothing downstream when the transcript did not actually change.
    let stripped = false;
    const transformedRows = base.map((msg) => {
      if (msg.role !== "assistant") return msg;
      // String content
      if (typeof msg.content === "string") {
        const transformed = strip(msg.content);
        if (transformed === msg.content) return msg;
        stripped = true;
        return { ...msg, content: transformed };
      }
      // Array content -- transform text blocks
      if (Array.isArray(msg.content)) {
        let changed = false;
        const blocks = msg.content.map((block) => {
          if (block.type === "text" && typeof block.text === "string") {
            const transformed = strip(block.text);
            if (transformed !== block.text) {
              changed = true;
              return { ...block, text: transformed };
            }
          }
          return block;
        });
        if (!changed) return msg;
        stripped = true;
        return { ...msg, content: blocks };
      }
      return msg;
    });
    return stripped ? transformedRows : base;
  }, [serverMessages, olderMessages, navigationMessages]);

  const timelineServer = useMemo(
    () => mergeOptimisticTimelinePreviews(transformedServer, optimisticSends),
    [optimisticSends, transformedServer],
  );

  // A stopped reply's words, until the transcript holds them (lib/stopped-replies.ts). Judged on the same rows that are
  // drawn, so the saved row takes their place in one commit.
  const timelineWithStopped = useMemo(
    () => drawStoppedReplies(timelineServer, stoppedReplies),
    [timelineServer, stoppedReplies],
  );
  useEffect(() => settleStopped(timelineServer), [settleStopped, stoppedReplies, timelineServer]);

  const mergedMessages = useMemo(
    () => mergeLiveReply(timelineWithStopped, streamingMessage),
    [timelineWithStopped, streamingMessage],
  );

  // The server's rows, then the sends it has not listed yet, in the order they
  // were sent. A send's own server row keeps its id (the row's key), so it takes
  // the pending row's place without a remount or a move.
  // First a message on its way into the chat, until the render that draws its bubble (useJoiningQueueRows). Apart from
  // the list, which must stay the same array as other rows land: a new one starts the queue panel's move again.
  const joiningRows = useMemo(
    () => stillJoining(joining, (id) => serverMessages.some((message) => durableEchoClientId(message) === id || message.coveredClientIds?.includes(id))),
    [joining, serverMessages],
  );
  const awaitingBubbleItems = useMemo<QueuedChatMessagePreview[]>(() => {
    if (joining.length === 0) return EMPTY_QUEUED_PREVIEWS;
    const listed = new Set(composerQueue.items.map((item) => item.idempotencyKey));
    const pendingIds = new Set(optimisticSends.filter((pending) => pending.queueItem).map((pending) => pending.id));
    const waiting = joining.filter(
      (item) =>
        !listed.has(item.idempotencyKey) &&
        !pendingIds.has(item.idempotencyKey) &&
        serverMessages.some((message) => durableEchoClientId(message) === item.idempotencyKey),
    );
    return waiting.length === 0 ? EMPTY_QUEUED_PREVIEWS : waiting.map(queuedChatMessagePreviewOf);
  }, [composerQueue.items, joining, optimisticSends, serverMessages]);
  const queuedMessages = useMemo<QueuedChatMessagePreview[]>(() => {
    const items = withJoiningRows(joiningRows, composerQueue.items);
    const rows = items.map(queuedChatMessagePreviewOf);
    const listed = new Set(items.map((item) => item.idempotencyKey));
    for (const pending of optimisticSends) {
      if (!pending.queueItem || listed.has(pending.id)) continue;
      const row = queuedChatMessagePreviewOf(pending.queueItem);
      if (row.kind === "message") rows.push({ ...row, pending: true });
    }
    return rows;
  }, [composerQueue.items, joiningRows, optimisticSends]);
  const queuedCount = queuedMessages.length;

  const clearEntryWindow = useCallback(() => {
    entryWindowRequestSequenceRef.current += 1;
    entryWindowFlightsRef.current.clear();
    if (navigationMessagesRef.current.length === 0) return;
    navigationMessagesRef.current = NO_MESSAGES;
    setNavigationMessages(NO_MESSAGES);
  }, []);

  const loadEntryWindow = useCallback((target: EntryWindowTarget): Promise<EntryWindowResult> => {
    const key = sessionKeyRef.current;
    const epoch = transcriptSyncEpochRef.current;
    if (!key || gateway.status !== "connected") {
      return Promise.resolve({ state: "unindexed", reason: "history_unavailable" });
    }
    if (isSessionMarkedNotFound(key)) {
      return Promise.resolve({ state: "gone", reason: "session_not_found" });
    }
    const flightKey = `${key}\u0000${epoch}\u0000${target.entryId}\u0000${target.entryTs ?? ""}`;
    const active = entryWindowFlightsRef.current.get(flightKey);
    if (active?.sessionKey === key && active.epoch === epoch) return active.promise;

    const requestSequence = entryWindowRequestSequenceRef.current + 1;
    entryWindowRequestSequenceRef.current = requestSequence;
    // The previous window goes before the new one is asked for. When there is
    // no window to drop this must stay a no-op: a fresh `[]` here re-merged
    // the whole transcript on every request.
    if (navigationMessagesRef.current.length > 0) {
      navigationMessagesRef.current = NO_MESSAGES;
      setNavigationMessages(NO_MESSAGES);
    }
    const promise: Promise<EntryWindowResult> = (async (): Promise<EntryWindowResult> => {
      try {
        const cursorAtStart = historyCursorRef.current;
        const response = await gateway.request("chat.history.page", {
          sessionKey: key,
          aroundEntryId: target.entryId,
          ...(target.entryTs === undefined ? {} : { aroundTs: target.entryTs }),
          limit: 50,
        });
        if (!response.ok && isSessionNotFoundResponse(response)) {
          markSessionNotFound(key);
          return { state: "gone", reason: "session_not_found" };
        }
        if (
          entryWindowRequestSequenceRef.current !== requestSequence ||
          !response.ok ||
          !response.payload ||
          !isMountedRef.current ||
          sessionKeyRef.current !== key ||
          transcriptSyncEpochRef.current !== epoch
        ) {
          return { state: "unindexed", reason: "history_unavailable" };
        }

        const payload = response.payload as HistoryPagePayload;
        const resolution = normalizeEntryWindowResolution(payload.resolution);
        if (resolution) return resolution;

        const responseCursor = transcriptCursorFromPage(payload);
        if (
          responseCursor &&
          (
            (cursorAtStart && !cursorsShareHistory(cursorAtStart, responseCursor)) ||
            (
              historyCursorRef.current &&
              !cursorsShareHistory(historyCursorRef.current, responseCursor)
            )
          )
        ) {
          return { state: "unindexed", reason: "history_changed" };
        }
        const rawPage = Array.isArray(payload.messages)
          ? payload.messages.filter(
              (message): message is Record<string, unknown> =>
                Boolean(message) && typeof message === "object" && !Array.isArray(message),
            )
          : [];
        const mapped = mapRawChatMessages(rawPage);
        const withAttachments = await injectPersistedAttachments(mapped, gateway);
        if (
          entryWindowRequestSequenceRef.current !== requestSequence ||
          !isMountedRef.current ||
          sessionKeyRef.current !== key ||
          transcriptSyncEpochRef.current !== epoch ||
          (
            responseCursor !== null &&
            historyCursorRef.current !== null &&
            !cursorsShareHistory(responseCursor, historyCursorRef.current)
          )
        ) {
          return { state: "unindexed", reason: "history_changed" };
        }
        const resolvedTarget = resolvedEntryWindowTarget(payload, withAttachments, target);
        if (!resolvedTarget) {
          return { state: "unindexed", reason: "entry_not_renderable" };
        }
        navigationMessagesRef.current = withAttachments;
        setNavigationMessages(withAttachments);
        return { state: "found", resolvedTarget };
      } catch {
        return { state: "unindexed", reason: "history_unavailable" };
      }
    })().finally(() => {
      if (entryWindowFlightsRef.current.get(flightKey)?.promise === promise) {
        entryWindowFlightsRef.current.delete(flightKey);
      }
    });
    entryWindowFlightsRef.current.set(flightKey, { epoch, sessionKey: key, promise });
    return promise;
  }, [gateway, isSessionMarkedNotFound, markSessionNotFound]);

  // Server-backed load-older: fetch the page just before the oldest loaded seq
  // via chat.history.page and prepend it. No-op once seq 1 (start of history)
  // is loaded. Guarded against concurrent calls and mid-fetch session switches.
  const oldestLoadedSeq = useMemo(
    () => minTranscriptSeq(combineOlderServer(olderMessages, serverMessages)),
    [olderMessages, serverMessages],
  );
  const hasMoreOlder = olderHistoryPossible && oldestLoadedSeq != null && oldestLoadedSeq > 1;
  // Returns the number of older messages actually prepended, so the caller can
  // widen its render window by exactly that many (older messages land at the
  // front; the window slices from the end, so it must grow to reveal them).
  const loadOlder = useCallback(async (): Promise<number> => {
    const key = sessionKeyRef.current;
    if (!key || isSessionMarkedNotFound(key) || gateway.status !== "connected") return 0;
    const epoch = transcriptSyncEpochRef.current;
    const activeFlight = loadingOlderRef.current;
    if (activeFlight?.sessionKey === key && activeFlight.epoch === epoch) return 0;
    const flight: OlderPageFlight = {
      epoch,
      sessionKey: key,
      id: olderPageFlightIdRef.current + 1,
    };
    olderPageFlightIdRef.current = flight.id;
    loadingOlderRef.current = flight;
    const cursorAtStart = historyCursorRef.current;
    const oldest = minTranscriptSeq([...olderMessagesRef.current, ...serverMessagesRef.current]);
    if (oldest == null || oldest <= 1) {
      if (loadingOlderRef.current === flight) loadingOlderRef.current = null;
      return 0; // already at the start of history
    }
    try {
      const res = await gateway.request("chat.history.page", {
        sessionKey: key,
        before: oldest,
        limit: OLDER_PAGE_SIZE,
      });
      if (!res.ok && isSessionNotFoundResponse(res)) {
        markSessionNotFound(key);
        return 0;
      }
      if (
        !res.ok ||
        !res.payload ||
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch
      ) return 0;
      const payload = res.payload as HistoryPagePayload;
      const responseCursor = transcriptCursorFromPage(payload);
      if (
        responseCursor &&
        (
          (cursorAtStart && !cursorsShareHistory(cursorAtStart, responseCursor)) ||
          (
            historyCursorRef.current &&
            !cursorsShareHistory(historyCursorRef.current, responseCursor)
          )
        )
      ) {
        // A rewrite landed while this page was in flight. Do not splice rows
        // from two histories together; the coordinator will replace the tail
        // and invalidate any previously loaded older pages once.
        void requestTranscriptSync("reset", "load-older-lineage-changed");
        return 0;
      }
      const rawPage = Array.isArray(payload.messages)
        ? payload.messages.filter(
            (message): message is Record<string, unknown> =>
              Boolean(message) && typeof message === "object" && !Array.isArray(message),
          )
        : [];
      const mapped = mapRawChatMessages(rawPage);
      if (mapped.length === 0) {
        // An empty older page means the server found nothing renderable below
        // `oldest` (it walks past suppressed switch markers, so it never returns
        // a spuriously-empty page while real older content still exists). So we
        // are at the true start of history: cover every seq below the current
        // floor (1..oldest-1) — which subsumes any hidden/synthetic rows the
        // page did carry, e.g. the kickoff at seq 1 or suppressed session-open
        // model/effort markers — so minTranscriptSeq drops to 1, hasMoreOlder
        // goes false, and the spinner clears instead of re-requesting the same
        // all-suppressed prefix forever.
        if (olderMessagesRef.current.length > 0) {
          setOlderMessages((prev) => coverSeqsBelow(prev, oldest));
        } else {
          atHistoryStartKeyRef.current = key;
          setServerMessages((prev) => coverSeqsBelow(prev, oldest));
        }
        return 0;
      }
      const withAttachments = await injectPersistedAttachments(mapped, gateway);
      if (
        !isMountedRef.current ||
        sessionKeyRef.current !== key ||
        transcriptSyncEpochRef.current !== epoch ||
        (
          responseCursor !== null &&
          historyCursorRef.current !== null &&
          !cursorsShareHistory(responseCursor, historyCursorRef.current)
        )
      ) return 0;
      // De-dup against everything already loaded (older + polled tail).
      const have = new Set(
        [...olderMessagesRef.current, ...serverMessagesRef.current].map((m) => m.messageId).filter(Boolean),
      );
      const fresh = withAttachments.filter((m) => !m.messageId || !have.has(m.messageId));
      if (fresh.length > 0) {
        setOlderMessages((prev) => {
          // Recheck inside the state transaction. A session reset or another
          // completed page may have changed the ref after the network guard.
          const currentIds = new Set(
            [...prev, ...serverMessagesRef.current].map((message) => message.messageId).filter(Boolean),
          );
          const stillFresh = fresh.filter(
            (message) => !message.messageId || !currentIds.has(message.messageId),
          );
          if (stillFresh.length === 0) return prev;
          const joined = [...stillFresh, ...prev];
          // hasMore false: nothing older renders (chat-history-index.ts walks
          // past the suppressed rows). Cover the seqs below this page in the
          // same commit, as an empty page does, so the floor reaches 1 now and
          // the sentinel does not ask for a page that can only come back empty
          // (`before:3` after 3004777e's last page, the review of 2026-10-13).
          const next = payload.hasMore === false
            ? coverSeqsBelow(joined, minTranscriptSeq(joined) ?? 1)
            : joined;
          olderMessagesRef.current = next;
          return next;
        });
      }
      return fresh.length;
    } catch {
      return 0; // best-effort; the user can retry by scrolling again
    } finally {
      if (loadingOlderRef.current === flight) loadingOlderRef.current = null;
    }
  }, [gateway, isSessionMarkedNotFound, markSessionNotFound, requestTranscriptSync]);

  const messages = mergedMessages;
  const visibleTimelineFingerprintRef = useRef("");

  // useEffect runs after React commits this hook's output. This is the closest
  // useful seam for comparing runtime receipt time with the order users see.
  useEffect(() => {
    if (!chatDebug.enabled) {
      visibleTimelineFingerprintRef.current = "";
      return;
    }
    const visibleOrder = chatTraceOrder(messages);
    const queue = queuedMessages.map((message, index) => ({
      index,
      clientId: message.id,
      kind: message.kind,
      status: message.status ?? "queued",
      ...(message.kind === "message"
        ? { preview: chatTraceMessage(message.preview) }
        : { settings: message.patch }),
    }));
    const fingerprint = JSON.stringify({ visibleOrder, queue });
    if (fingerprint === visibleTimelineFingerprintRef.current) return;
    visibleTimelineFingerprintRef.current = fingerprint;
    chatDebug.log(
      "ui",
      "timeline:ui-committed",
      { sessionKey: sessionKey ?? undefined, data: { visibleOrder, queue } },
      `${messages.length} visible, ${queue.length} queued`,
    );
  }, [messages, queuedMessages, sessionKey]);

  const cancelRun = useCallback(async () => {
    const key = sessionKeyRef.current;
    const preprocessingAudio = composerQueueRef.current.items.find(
      (item) =>
        item.kind === "message" &&
        item.state === "preprocessing" &&
        item.processingKind === "audio",
    );
    if (key && preprocessingAudio && !activeRunIdRef.current) {
      try {
        const response = await gateway.request("chat.queue.remove", {
          sessionKey: key,
          idempotencyKey: preprocessingAudio.idempotencyKey,
        });
        const payload = response.payload as { cancelled?: boolean; queue?: unknown } | undefined;
        const snapshot = normalizeQueueSnapshot(payload?.queue, key);
        if (snapshot) applyServerQueueSnapshot(snapshot);
        if (response.ok && payload?.cancelled === true) {
          clearRuntimeState("durable-delivery-cancelled", key);
          return;
        }
      } catch {
        // The delivery may have crossed into an agent run. Fall through to
        // chat.abort, which resolves that race safely on the server.
      }
    }
    // chat.abort takes back the queued messages the reply hasn't read, lets them go next, and broadcasts
    // `"chat.queue"` to every connected device. A queue the person had paused stays paused.
    await cancelRunCore();
  }, [applyServerQueueSnapshot, cancelRunCore, clearRuntimeState, gateway]);

  const hasAudioPreprocessing = composerQueue.items.some(
    (item) =>
      item.kind === "message" &&
      item.state === "preprocessing" &&
      item.processingKind === "audio",
  );

  return {
    messages,
    queuedMessages,
    queuedCount,
    awaitingBubbleItems,
    isRunning: isRunning || hasAudioPreprocessing,
    isCompacting: liveCompactionState.compacting,
    liveCompaction: liveCompactionState.card,
    replyStuck,
    sessionNotFound,
    damagedChat,
    isLoadingHistory,
    initialHistoryReady,
    seededFromRevisitCache,
    isQueuePaused,
    queuePauseReason,
    cliWaitReason: composerQueue.cliWaitReason ?? null,
    isQueueReconnecting,
    modelOverride,
    modelInitiatedBy,
    modelChosenBy,
    sessionThinkingLevel,
    sessionThinkingLevelIsOverride,
    sessionThinkingLevelSource,
    sessionRouteThinking,
    sessionFastMode,
    a2aRepliesAllowedUntil,
    sessionModelFallback,
    sessionRouteDecision,
    sessionTemporaryFallback,
    sessionRepinNotice,
    cooldownWait,
    notifyDirectSessionSettingsApplied,
    sessionAccountBilling,
    sessionSettingsRead: Boolean(sessionKey && sessionSettingsKey === sessionKey),
    hasMoreOlder,
    loadOlder,
    loadEntryWindow,
    clearEntryWindow,
    sendMessage,
    enqueueSessionSettingsChange,
    settingsChangeMustQueue,
    cancelSessionSettingsChange,
    removeQueuedMessage,
    updateQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    editingQueuedId,
    startEditingQueued,
    stopEditingQueued,
    pauseQueue,
    resumeQueue,
    cancelRun,
  };
}
