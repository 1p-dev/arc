/* eslint-disable react-refresh/only-export-components */
import { newChatSessionKey } from "@/lib/harness-agents";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { ThreadMessageLike as AuiThreadMessageLike } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import { hasThreadBubble } from "@/hooks/useJoiningQueueRows";
import { toast } from "sonner";
import type { SessionMessage } from "@/contexts/SessionContext";
import { useSession, parseAgentIdFromKey } from "@/contexts/SessionContext";
import { useGateway } from "@/gateway/hooks";
import { noteChatStarted } from "@/gateway/sessionIndexReadCache";
import { recordAgentUsage } from "@/hooks/useAgentUsage";
import { VoiceSendProvider, type VoiceSendFn } from "@/contexts/VoiceSendContext";
import {
  useChatSync,
  type CooldownWaitInfo,
  type EntryWindowResult,
  type EntryWindowTarget,
  type ToolEventInfo,
  type RpcAttachment,
  type RunCompleteInfo,
  type QueuedChatMessagePreview,
  type SendMessageOptions,
  type SendOutcome,
} from "@/hooks/useChatSync";
import { ChatCooldownWaitProvider } from "@/components/chat/WaitingForResetNotice";
import { convertToThreadMessages } from "@/lib/message-converter";
import {
  SendPreAcceptError,
  type ComposerQueueWaitReason,
  type QueuePauseReason,
} from "@/lib/server-composer-queue";
import { WAITING_FOR_OTHER_CHAT } from "@/lib/queue-wait-words";
import { ReplyWaitingLabelContext } from "@/components/assistant-ui/thread/reply-waiting-label";
import { INITIAL_WINDOW, WINDOW_STEP, sliceTailWindow } from "@/lib/message-window";
import { withoutModelOnlyRows } from "@/lib/model-only-rows";
import { usePageToDrawnRow } from "@/components/assistant-ui/usePageToDrawnRow";
import { indexTelephonyCalls } from "@/lib/telephony-calls";
import { clearTelephonyCalls, publishTelephonyCalls } from "@/lib/telephony-call-store";
import { TelephonyCallsContext, type TelephonyCallsContextValue } from "@/components/assistant-ui/thread/contexts";
import type { RawChatMessage, ThreadMessageLike } from "@/lib/message-converter";
import { chatDebug } from "@/lib/chat-debug";
import { keepMessageAsDraft } from "@/lib/chat-draft-handoff";
import { writeComposerDraft } from "@/lib/composer-drafts";
import { appliedPicksOf, hasNewerPicks } from "@/lib/newer-picks";
import {
  entryNavigationKey,
  type EntryNavigationTarget,
} from "@/components/assistant-ui/entry-navigation";
import {
  findThreadNavigationTargetByEntryId,
  type ThreadNavigationDomTarget,
} from "@/components/assistant-ui/thread/thread-navigation";
import {
  appendAttachmentManifest,
  buildSignedWorkspaceFileUrl,
  describeChatAttachmentUploadError,
  type ChatAttachmentRef,
  uploadChatAttachment,
} from "@/lib/chat-attachment-store";
import { ChatAttachmentAdapter } from "@/lib/chat-attachment-adapter";
import {
  clearUploadCheckpoint,
  readUploadCheckpoint,
  saveUploadCheckpoint,
} from "@/lib/chat-upload-checkpoints";
import { getVoiceMediaStore } from "@/lib/voice-media-store";
import type { AudioRecordingResult } from "@/hooks/useAudioRecorder";
import {
  useChatModelSendRef,
  useChatModel,
  useChatModelChatStartedRef,
  useChatModelSessionSettingsCancelRef,
  useChatModelSessionSettingsQueueRef,
  useChatModelSettingsWaitRef,
  useChatModelSessionSettingsAppliedRef,
  useChatModelSessionKeyRef,
} from "@/contexts/ChatModelContext";
import { useServerPinSync } from "@/lib/sessionPinSync";
import { InboxEntryRuntime, type InboxEntryRuntimeSource } from "@/components/assistant-ui/InboxEntryRuntime";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";
import { useStartTurns, type StartTurn } from "@/hooks/useStartTurns";
import { useWakeLock } from "@/hooks/useWakeLock";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSurfacePresence, type PresenceSurface } from "@/hooks/useSurfacePresence";
import { useSidekickFrontTab } from "@/lib/sidekick-frontTab";
import { usePresentation } from "@/contexts/PresentationContext";
import { isSidekickPresentation } from "@/lib/presentation";
import { useProject } from "@/contexts/ProjectContext";
import { DEFAULT_PROJECT_ID, stampSessionProject } from "@/monitors/projects";
import { useAgentList } from "@/monitors/hooks";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { useRemoteReplyWaiting } from "@/hooks/useRemoteReplyWaiting";
import { useHostedChatView } from "@/hooks/useHostedChatView";
import type { DamagedChat } from "@/lib/damaged-chat";
import { useSessionSpeakers } from "@/hooks/useSessionSpeakers";
import { HostedChatContext } from "@/components/chat/hosted-chat-context";
import { ChatSpeakerContactsContext } from "@/components/chat/chat-speakers-context";
import { isA2aHostedSessionKey } from "@/lib/a2a-connections";
import {
  AGENT_AUDIO_AUTOPLAY_GROUP,
  ChatAudioPlaybackEventsContext,
  ChatAudioAutoplayTargetsContext,
  createChatAudioPlaybackEvents,
  createChatAudioAutoplayState,
  createChatReplyContinuationState,
  getChatAudioAutoplayTargets,
  getLatestAutoplaySourcesByGroup,
  reconcileChatAudioAutoplayState,
  reconcileChatReplyContinuationState,
} from "@/lib/chat-audio-autoplay";
import type { ReplyStuck } from "@/lib/reply-stuck";

const attachmentAdapter = new ChatAttachmentAdapter();

/** Stable identity-conversion fn passed to useExternalStoreRuntime. Our
 *  ThreadMessageLike is the runtime's expected shape, so this is a no-op.
 *  Pinning at module scope keeps the prop reference stable across renders --
 *  some assistant-ui internals re-initialise when convertMessage changes.
 *
 *  The cast bridges our local ThreadMessageLike to assistant-ui's: the only
 *  divergence is our custom audio part (`{ type: "audio", url }`), which we
 *  render ourselves via extractAudioParts/AudioMessagePart rather than through
 *  assistant-ui's part registry, so its shape never reaches the runtime. */
const identityConvertMessage = (msg: ThreadMessageLike): ThreadMessageLike => msg;

/** Stable adapters object. Inline object literals create a new reference per
 *  render which can trip the runtime's effect dependencies; pinning at module
 *  scope avoids unnecessary store re-inits. */
const RUNTIME_ADAPTERS = { attachments: attachmentAdapter };

/**
 * Run `work` in a task of its own, after the one in which assistant-ui hands a send to React.
 *
 * A send empties the composer at once, and assistant-ui publishes the empty composer and the new message together,
 * in one task it posts on a MessageChannel. A re-render of the page inside the keydown task reads the composer
 * already empty and commits it alone, a task before the message, so the browser paints a frame with the message
 * nowhere. Posted messages run in the order they were posted, so work posted from the send runs after that flush.
 */
function afterSendFlush(work: () => void): void {
  if (typeof MessageChannel === "undefined") {
    setTimeout(work, 0);
    return;
  }
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    work();
  };
  channel.port2.postMessage(null);
}

// ---------------------------------------------------------------------------
// Message window context -- allows Thread to trigger "load older messages"
// (its size and slicing live in @/lib/message-window)
// ---------------------------------------------------------------------------

export interface MessageWindowCtx {
  hasOlder: boolean;
  /** Resolves true when the window grew or a server page added records. */
  loadOlder: () => Promise<boolean>;
  entryNavigation: ChatEntryNavigationState;
  navigationTarget: ThreadNavigationDomTarget | null;
}
export type ChatEntryNavigationState =
  | { key: ""; state: "idle" }
  | { key: string; state: "loading"; target: EntryNavigationTarget }
  | {
      key: string;
      state: "found";
      target: EntryNavigationTarget;
      resolvedTarget: EntryWindowTarget;
    }
  | {
      key: string;
      state: "summarised";
      target: EntryNavigationTarget;
      compaction: { operationId: string; compactionEntryId: string };
    }
  | {
      key: string;
      state: "gone" | "unindexed";
      target: EntryNavigationTarget;
      reason?: string;
    };

const IDLE_ENTRY_NAVIGATION: ChatEntryNavigationState = { key: "", state: "idle" };
const MessageWindowContext = createContext<MessageWindowCtx>({
  hasOlder: false,
  loadOlder: async () => false,
  entryNavigation: IDLE_ENTRY_NAVIGATION,
  navigationTarget: null,
});
export function useMessageWindow() { return useContext(MessageWindowContext); }

function initialEntryNavigationState(
  target: EntryNavigationTarget | null | undefined,
  key = entryNavigationKey(target ?? null),
): ChatEntryNavigationState {
  if (!target) return IDLE_ENTRY_NAVIGATION;
  if (target.kind === "gone") {
    return { key, state: "gone", target, reason: target.reason };
  }
  return { key, state: "loading", target };
}

function resolvedEntryNavigationState(
  key: string,
  target: EntryNavigationTarget,
  result: EntryWindowResult,
): ChatEntryNavigationState {
  if (result.state === "found") {
    return { key, state: "found", target, resolvedTarget: result.resolvedTarget };
  }
  if (result.state === "summarised") {
    return { key, state: "summarised", target, compaction: result.compaction };
  }
  return { key, state: result.state, target, reason: result.reason };
}

// Authoritative history state for Thread's loading and confirmed-empty gates.
export interface ChatHistoryState {
  /** The first read, or paging back past rows that draw nothing to one that does. */
  loading: boolean;
  /** The transcript rows loaded, straight from useChatSync. Some may draw nothing. */
  messageCount: number;
  /** The messages handed to assistant-ui, so Thread can tell a chat with nothing to show from the brief handoff before
   *  assistant-ui has published them into its own store. */
  drawnMessageCount: number;
  historyKey: string;
  /** Mount painted from the revisit transcript cache: rows are the exact tail
   *  rendered moments ago, so Thread reveals without the settle heuristic. */
  seededFromRevisitCache: boolean;
  /** True when the opened session no longer exists on the server (`session_not_found`). */
  sessionNotFound?: boolean;
  /** Set when the runtime can't read the chat's stored settings and won't run it (`lib/damaged-chat.ts`). */
  damagedChat?: DamagedChat | null;
}
const ChatHistoryContext = createContext<ChatHistoryState>({
  loading: false,
  messageCount: 0,
  drawnMessageCount: 0,
  historyKey: "",
  seededFromRevisitCache: false,
  sessionNotFound: false,
});
export function useChatHistoryState() { return useContext(ChatHistoryContext); }
export function useChatLoadingHistory() { return useChatHistoryState().loading; }

/**
 * True while a compaction is running for this session.
 *
 * Deliberately separate from the durable `compaction` system entry: that entry
 * reaches the browser in a transcript snapshot, which during a run generally
 * arrives only after the run ends -- so a compaction that took over a minute
 * showed the operator nothing at all. This comes off the live runtime stream.
 */
const ChatCompactionContext = createContext<boolean>(false);
export function useChatIsCompacting() { return useContext(ChatCompactionContext); }

/**
 * The name of the agent on another installation this chat is waiting for, or
 * null when it is waiting for nobody (`hooks/useRemoteReplyWaiting`). Never the
 * thread's running state: the thread draws one quiet line from it and the
 * composer offers Stop, and nothing else changes.
 */
const ChatRemoteReplyWaitingContext = createContext<string | null>(null);
export function useChatRemoteReplyWaiting() { return useContext(ChatRemoteReplyWaitingContext); }

/**
 * True while the runtime says this chat's turn has made no progress for its
 * stuck threshold (#778; `useChatSync`'s `replyStuck`). The thread draws one
 * quiet line from it, pointing at Stop unless it is "starting" (the turn has not
 * made its first request yet); nothing else changes and nothing stops.
 */
const ChatReplyStuckContext = createContext<ReplyStuck>(false);
export function useChatReplyStuck() { return useContext(ChatReplyStuckContext); }

/** Whether this chat's agent runs on another installation, as the provider asked `isRemoteAgent`. */
const ChatAgentIsRemoteContext = createContext<boolean>(false);
/** The surface this chat is drawn on, as its presence reports it: "webchat", or "site-assist" in the Help sidebar. */
const ChatPresenceSurfaceContext = createContext<string>("webchat");
export function useChatPresenceSurface() { return useContext(ChatPresenceSurfaceContext); }
export function useChatAgentIsRemote() { return useContext(ChatAgentIsRemoteContext); }

/**
 * True when the live compaction banner is on screen.
 *
 * The same "Compacting the conversation" pill has two sources: this live one,
 * and the durable `compaction` system entry sitting in transcript position.
 * Both were right on their own -- the live one exists because the durable
 * entry usually lands only after the run ends -- but while a reply was still
 * streaming the durable row was kept AND the banner was up, so the operator
 * saw the pill twice.
 *
 * The live banner wins because it tracks the run as it happens, where the
 * durable row is written after the fact. (It used to win for a second reason,
 * that it was pinned above the composer and so survived scrolling; it now
 * renders at the end of the transcript, so that no longer applies.) The
 * durable row reads this to stand down, and still renders when the banner
 * cannot: a read-only transcript, a reconnect, a runtime whose live event
 * never arrived.
 *
 * Deliberately a second value rather than folding readOnly into
 * `useChatIsCompacting`: that one also guards a STALE durable row, and must
 * keep meaning "the runtime says a compaction is running" on its own.
 */
const ChatCompactionBannerContext = createContext<boolean>(false);
export function useChatCompactionBannerVisible() { return useContext(ChatCompactionBannerContext); }

export interface ChatComposerCtx {
  sessionKey: string;
  draftId: string;
  agentName: string;
  queuedMessages: QueuedChatMessagePreview[];
  queuedCount: number;
  isQueuePaused: boolean;
  /** Why the server paused the queue: `"user"` (Stop / Pause) or `"error"`. */
  queuePauseReason: QueuePauseReason | null;
  /** Present while this chat waits on a command-line backend (`other_chat` or `after_reply`). */
  cliWaitReason?: ComposerQueueWaitReason | null;
  /** True while the WebSocket is disconnected; header shows Reconnecting. */
  isQueueReconnecting: boolean;
  removeQueuedMessage: (id: string) => void;
  updateQueuedMessage: (id: string, text: string, displayText?: string) => Promise<boolean>;
  moveQueuedMessage: (id: string, targetId: string) => void;
  clearQueuedMessages: () => void;
  editingQueuedId: string | null;
  startEditingQueued: (id: string) => void;
  stopEditingQueued: () => void;
  pauseQueue: () => void;
  resumeQueue: (id?: string) => void;
  /** True on an Inbox entry surface; gates Inbox-only held-reply wording and buttons. */
  inboxEntry?: boolean;
  /** Opens the underlying chat session for a held Inbox reply (e.g. to compact or switch model). */
  openHeldChat?: () => void;
  /** The person pressed Stop and has sent nothing in this chat since: their last message has no reply on its way. */
  stoppedSinceSend?: boolean;
  /** True when the chat cannot use start-time Run on (remote agent, hosted chat, or read-only). */
  runOnBlocked?: boolean;
  /** A new chat whose first message has not been accepted yet. An opened chat is never one, from its first render on. */
  isDraft?: boolean;
  /** Send a message programmatically (a card press). */
  sendMessage: (
    text: string,
    extraSystemPrompt?: string,
    attachments?: RpcAttachment[],
    displayText?: string,
    options?: SendMessageOptions,
  ) => Promise<SendOutcome>;
  /** The chat is only read here: `sendMessage` answers "refused", and nothing in the chat says so. */
  readOnly?: boolean;
  /** Whether the chat this was read in is still the one open here, for a send that had to wait. */
  chatIsOpen?: () => boolean;
}

const DEFAULT_CHAT_COMPOSER_CTX: ChatComposerCtx = {
  sessionKey: "",
  draftId: "",
  agentName: "",
  queuedMessages: [],
  queuedCount: 0,
  isQueuePaused: false,
  queuePauseReason: null,
  cliWaitReason: null,
  isQueueReconnecting: false,
  removeQueuedMessage: () => {},
  updateQueuedMessage: async () => false,
  moveQueuedMessage: () => {},
  clearQueuedMessages: () => {},
  editingQueuedId: null,
  startEditingQueued: () => {},
  stopEditingQueued: () => {},
  pauseQueue: () => {},
  resumeQueue: () => {},
  runOnBlocked: false,
  sendMessage: async () => {},
};

const EMPTY_AWAITING_BUBBLES: readonly QueuedChatMessagePreview[] = [];

const ChatComposerContext = createContext<ChatComposerCtx>(DEFAULT_CHAT_COMPOSER_CTX);
const RawChatComposerContext = createContext<ChatComposerCtx>(DEFAULT_CHAT_COMPOSER_CTX);
const AwaitingDrawnRowsContext = createContext<readonly QueuedChatMessagePreview[]>(EMPTY_AWAITING_BUBBLES);

/** The place a first message was sent with, or null when none was picked. */
function sentRunOn(overrides: Record<string, unknown> | undefined): string | null {
  const runOn = overrides?.runOn;
  return typeof runOn === "string" && runOn !== "auto" ? runOn : null;
}

const ignoreChatMutation = () => {};
const ignoreAsyncChatMutation = async () => false;

export function useChatComposer() {
  return useContext(ChatComposerContext);
}

/**
 * The chat's session key for a gallery that mounts the real Thread without the runtime provider (ui/dev-cards), so a
 * part of the thread that reads it (the end-of-chat cache line) can be shown there. Nothing in the app uses it.
 */
export function GallerySessionKeyProvider({ sessionKey, children }: { sessionKey: string; children: ReactNode }) {
  const outer = useContext(ChatComposerContext);
  return <ChatComposerContext.Provider value={{ ...outer, sessionKey }}>{children}</ChatComposerContext.Provider>;
}

// ---------------------------------------------------------------------------
// Transform callback types (re-exported for consumers)
// ---------------------------------------------------------------------------

interface TransformAssistantTextInput {
  text: string;
  runId: string;
  done: boolean;
  sessionKey: string;
}

export type TransformAssistantText = (
  input: TransformAssistantTextInput,
) => string;

interface TransformUserMessageInput {
  text: string;
  sessionKey: string;
  agentName: string;
}

interface TransformUserMessageOutput {
  text: string;
  /** Text shown in the chat bubble. Defaults to `text` when omitted. */
  displayText?: string;
  extraSystemPrompt?: string;
}

export type TransformUserMessage = (
  input: TransformUserMessageInput,
) => string | TransformUserMessageOutput;

export interface AutoSendMessageConfig {
  text: string;
  displayText?: string;
  extraSystemPrompt?: string;
  suppressPreview?: boolean;
  /** Only fire if the session's history is empty once it has loaded. */
  onlyWhenEmpty?: boolean;
  /** Start-time settings for the new session, such as the skills it starts with (lib/startChat.ts). */
  sessionOverrides?: Record<string, unknown>;
  /** Called once the first send is accepted by the runtime (not refused and not rejected pre-accept). */
  onAccepted?: (sessionKey: string) => void;
  /** Called if the first send is refused or rejects pre-accept. */
  onRefused?: () => void;
}

export interface ChatUploadProgressState {
  active: boolean;
  label: string;
  value: number;
  canCancel: boolean;
  cancel?: () => void;
}

const idleUploadProgress: ChatUploadProgressState = {
  active: false,
  label: "",
  value: 0,
  canCancel: false,
};

export const ChatUploadProgressContext = createContext<ChatUploadProgressState>(idleUploadProgress);

export function useChatUploadProgress(): ChatUploadProgressState {
  return useContext(ChatUploadProgressContext);
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * Upload a composer draft's attachments to the workspace and return the RPC
 * shape a turn carries.
 *
 * Shared by the text path and the voice path. It used to live inline in
 * `onNew`, which is why a voice note went out carrying only its recording:
 * the second path had no way to reach it and simply did not include the
 * draft's files (#536). Copying it would have been the faster fix and the
 * wrong one -- a duplicated upload path is a second place for checkpoints,
 * abort handling and progress to drift.
 */
export function useComposerAttachmentUpload(
  gateway: ReturnType<typeof useGateway>,
  uploadAgentId: string,
  setUploadProgress: (state: ChatUploadProgressState) => void,
) {
  return useCallback(
    async (
      composerAttachments: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
      uploadAbort: AbortController,
    ): Promise<{ attachments: RpcAttachment[]; attachmentRefs: ChatAttachmentRef[] }> => {
      const attachments: RpcAttachment[] = [];
      const attachmentRefs: ChatAttachmentRef[] = [];
      const uploadable = composerAttachments.filter((att) => att.file);
      if (uploadable.length === 0) return { attachments, attachmentRefs };

      const totalBytes = uploadable.reduce((sum, att) => sum + (att.file?.size ?? 0), 0);
      let uploadedBytes = 0;
      const label = uploadable.length === 1
        ? "Uploading 1 attachment..."
        : `Uploading ${uploadable.length} attachments...`;
      const updateProgress = (loaded: number, canCancel = true) => {
        setUploadProgress({
          active: true,
          label,
          value: totalBytes > 0 ? Math.min(canCancel ? 99 : 100, Math.round((loaded / totalBytes) * 100)) : 0,
          canCancel,
          cancel: canCancel ? () => uploadAbort.abort() : undefined,
        });
      };

      updateProgress(Math.min(totalBytes, Math.max(1, Math.floor(totalBytes * 0.04))));

      for (const att of uploadable) {
        const file = att.file;
        if (!file) continue;

        const fileName = att.name || file.name || `attachment-${Date.now()}`;
        const mimeType = file.type || att.contentType || "application/octet-stream";
        // Resume an upload this file already started, so a reload part-way
        // through a large attachment costs the operator a re-pick rather
        // than the whole transfer.
        const ref = await uploadChatAttachment(gateway, uploadAgentId, {
          fileName,
          mimeType,
          file,
          checkpoint: readUploadCheckpoint(uploadAgentId, file, fileName),
          onCheckpoint: (checkpoint) => {
            saveUploadCheckpoint(uploadAgentId, file, fileName, checkpoint);
          },
          onProgress: ({ loaded }) => updateProgress(uploadedBytes + loaded),
          signal: uploadAbort.signal,
        });
        clearUploadCheckpoint(uploadAgentId, file, fileName);
        uploadedBytes += file.size;
        updateProgress(uploadedBytes);
        const url = await buildSignedWorkspaceFileUrl(gateway, ref, {
          download: !mimeType.startsWith("image/") && !mimeType.startsWith("audio/"),
          fileName: ref.fileName,
        });

        attachmentRefs.push(ref);

        // Deliberately no inline base64 here, for any type. The bytes are
        // already uploaded and the reference identifies them; duplicating a
        // photo into the message put it into the browser outbox too, where a
        // handful of them exhausted localStorage and stalled the send. The
        // runtime loads images from the reference when it builds the native
        // block.
        attachments.push({
          mimeType,
          fileName: ref.fileName,
          workspaceId: ref.workspaceId,
          path: ref.path,
          size: ref.size,
          url,
        });
      }

      updateProgress(totalBytes, false);
      return { attachments, attachmentRefs };
    },
    [gateway, uploadAgentId, setUploadProgress],
  );
}

function SyncedChatComposerProvider({ children }: { children: ReactNode }) {
  const base = useContext(RawChatComposerContext);
  const awaiting = useContext(AwaitingDrawnRowsContext);
  // Keep a joining message's queue row until `@assistant-ui/store` (the exact store `ThreadMessageList` reads)
  // publishes its bubble, so the row leaves in the same React commit the bubble mounts instead of guessing a fixed
  // frame delay. Returns "" in O(1) whenever nothing is joining.
  const pendingSignature = useAuiState((s) => {
    if (awaiting.length === 0) return "";
    const threadMessages = s.thread?.messages;
    if (!Array.isArray(threadMessages)) return "";
    let out = "";
    for (const row of awaiting) {
      if (!hasThreadBubble(threadMessages, row.id)) {
        out = out ? `${out}\u0000${row.id}` : row.id;
      }
    }
    return out;
  });
  const value = useMemo<ChatComposerCtx>(() => {
    if (!pendingSignature) return base;
    const pendingIds = new Set(pendingSignature.split("\u0000"));
    const listed = new Set(base.queuedMessages.map((row) => row.id));
    const kept = awaiting.filter((row) => pendingIds.has(row.id) && !listed.has(row.id));
    if (kept.length === 0) return base;
    const queuedMessages = [...kept, ...base.queuedMessages];
    return { ...base, queuedMessages, queuedCount: queuedMessages.length };
  }, [base, awaiting, pendingSignature]);
  return <ChatComposerContext.Provider value={value}>{children}</ChatComposerContext.Provider>;
}

/**
 * Every context the real Thread and composer read, in one stack, so each runtime mode feeds the same components.
 */
export function ChatRuntimeContextStack({
  runtime,
  onSendAudio,
  onSendAudioChunk,
  voiceSendRef,
  uploadProgress,
  chatComposerCtx,
  awaitingDrawnRows = EMPTY_AWAITING_BUBBLES,
  messageWindowCtx,
  chatHistoryState,
  isCompacting,
  presenceSurface,
  remoteAgent,
  remoteReplyWaitingFor,
  replyWaitingLabel = null,
  cooldownWait = null,
  replyStuck,
  isRunning,
  hostedChatView,
  speakerContacts,
  readOnly,
  audioAutoplayTargets,
  audioPlaybackEvents,
  telephonyCallsCtx,
  children,
}: {
  runtime: ReturnType<typeof useExternalStoreRuntime>;
  onSendAudio: ComponentProps<typeof AudioRecordingProvider>["onSendAudio"];
  onSendAudioChunk: ComponentProps<typeof AudioRecordingProvider>["onSendAudioChunk"];
  voiceSendRef: ComponentProps<typeof VoiceSendProvider>["value"];
  uploadProgress: ChatUploadProgressState;
  chatComposerCtx: ChatComposerCtx;
  awaitingDrawnRows?: readonly QueuedChatMessagePreview[];
  messageWindowCtx: MessageWindowCtx;
  chatHistoryState: ChatHistoryState;
  isCompacting: boolean;
  presenceSurface: PresenceSurface | null;
  remoteAgent: boolean;
  remoteReplyWaitingFor: string | null;
  replyWaitingLabel?: string | null;
  cooldownWait?: CooldownWaitInfo | null;
  replyStuck: ReplyStuck;
  isRunning: boolean;
  hostedChatView: ComponentProps<typeof HostedChatContext.Provider>["value"];
  speakerContacts: ComponentProps<typeof ChatSpeakerContactsContext.Provider>["value"];
  readOnly: boolean;
  audioAutoplayTargets: ComponentProps<typeof ChatAudioAutoplayTargetsContext.Provider>["value"];
  audioPlaybackEvents: ComponentProps<typeof ChatAudioPlaybackEventsContext.Provider>["value"];
  telephonyCallsCtx: TelephonyCallsContextValue;
  children: ReactNode;
}) {
  // AssistantRuntimeProvider and AssistantProviderBase are React.memo'd; keep their children element
  // referentially stable across streaming updates so runtime/store resources do not re-run on every chunk.
  const runtimeChildren = useMemo(
    () => <SyncedChatComposerProvider>{children}</SyncedChatComposerProvider>,
    [children],
  );
  return (
    <AudioRecordingProvider onSendAudio={onSendAudio} onSendAudioChunk={onSendAudioChunk}>
      <VoiceSendProvider value={voiceSendRef}>
      <ChatUploadProgressContext.Provider value={uploadProgress}>
      <RawChatComposerContext.Provider value={chatComposerCtx}>
      <AwaitingDrawnRowsContext.Provider value={awaitingDrawnRows}>
      <MessageWindowContext.Provider value={messageWindowCtx}>
      <ChatHistoryContext.Provider value={chatHistoryState}>
      <ChatCompactionContext.Provider value={isCompacting}>
      <ChatPresenceSurfaceContext.Provider value={presenceSurface ?? "webchat"}>
      <ChatAgentIsRemoteContext.Provider value={remoteAgent}>
      <ChatRemoteReplyWaitingContext.Provider value={remoteReplyWaitingFor}>
      <ReplyWaitingLabelContext.Provider value={replyWaitingLabel}>
      <ChatCooldownWaitProvider value={readOnly || isRunning ? null : cooldownWait}>
      <ChatReplyStuckContext.Provider value={isRunning ? replyStuck : false}>
      <HostedChatContext.Provider value={hostedChatView}>
      <ChatSpeakerContactsContext.Provider value={speakerContacts}>
      <ChatCompactionBannerContext.Provider value={isCompacting && !readOnly}>
      <ChatAudioAutoplayTargetsContext.Provider value={audioAutoplayTargets}>
      <ChatAudioPlaybackEventsContext.Provider value={audioPlaybackEvents}>
      <TelephonyCallsContext.Provider value={telephonyCallsCtx}>
        <AssistantRuntimeProvider runtime={runtime}>
          {runtimeChildren}
        </AssistantRuntimeProvider>
      </TelephonyCallsContext.Provider>
      </ChatAudioPlaybackEventsContext.Provider>
      </ChatAudioAutoplayTargetsContext.Provider>
      </ChatCompactionBannerContext.Provider>
      </ChatSpeakerContactsContext.Provider>
      </HostedChatContext.Provider>
      </ChatReplyStuckContext.Provider>
      </ChatCooldownWaitProvider>
      </ReplyWaitingLabelContext.Provider>
      </ChatRemoteReplyWaitingContext.Provider>
      </ChatAgentIsRemoteContext.Provider>
      </ChatPresenceSurfaceContext.Provider>
      </ChatCompactionContext.Provider>
      </ChatHistoryContext.Provider>
      </MessageWindowContext.Provider>
      </AwaitingDrawnRowsContext.Provider>
      </RawChatComposerContext.Provider>
      </ChatUploadProgressContext.Provider>
      </VoiceSendProvider>
    </AudioRecordingProvider>
  );
}

export type AgentRuntimeProviderProps = {
  agentName: string;
  /** Explicit session key to continue. If omitted, a new key is generated. */
  sessionKey?: string;
  /** Keep the transcript observable without allowing sends or session controls. */
  readOnly?: boolean;
  /** Stable logical identity for composer drafts when the runtime session key is temporary. */
  composerDraftId?: string;
  /** Pre-loaded messages (from session preview) to seed the thread. */
  initialMessages?: SessionMessage[];
  /** If set, automatically sends this message once after mount. */
  autoSendMessage?: string | AutoSendMessageConfig;
  /** Exact transcript entry requested by the current chat URL. */
  entryNavigationTarget?: EntryNavigationTarget | null;
  /** Optional user message transform before sending to runtime. */
  transformUserMessage?: TransformUserMessage;
  /** Optional streaming text transform (e.g. strip artifact blocks before rendering). May have side effects -- only called from event handlers. */
  transformAssistantText?: TransformAssistantText;
  /** Pure text-only transform for server history. Called during render (useMemo) so must NOT trigger state updates. */
  stripAssistantText?: (text: string) => string;
  /** Fires when a tool call completes during streaming. */
  onToolComplete?: (info: ToolEventInfo) => void;
  /** Fires when a run completes (lifecycle:end). */
  onRunComplete?: (info: RunCompleteInfo) => void;
  /** Fires once when the first message is sent (text or audio), with the session key. */
  onChatStarted?: (sessionKey: string) => void;
  /** Viewer kind reported to the runtime's surface-presence registry while
   *  this runtime is mounted (standing [Active surfaces: ...] prompt line).
   *  Defaults to "webchat"; the site-assist panel passes "site-assist";
   *  pass null to opt out. */
  presenceSurface?: PresenceSurface | null;
  /** The page is a window with one item of the chat and not the chat: it does not count as reading it (`useChatSync`). */
  itemWindow?: boolean;
  /**
   * Entry mode: the Inbox entry this runtime answers. Its messages are the entry's own thread, and every send (typed,
   * dictated, attached, a voice note, a card press) goes only through `operator.replyToRequest` with its requestId.
   * An entry with no requestId sends nothing: each path throws. Session props (sessionKey, autoSendMessage and the
   * rest) are ignored in this mode.
   */
  inboxEntry?: InboxEntryRuntimeSource | null;
  children: ReactNode;
};

/**
 * The chat's runtime: the stream, the composer's send paths and every context the real Thread and composer read.
 */
export function AgentRuntimeProvider({ inboxEntry, ...props }: AgentRuntimeProviderProps) {
  // Entry mode never mounts the chat session's runtime, so no send path there (chat.send, the browser outbox, the
  // composer queue) exists to fall back to: every send of an entry ends in operator.replyToRequest or throws. Keyed by
  // the entry, so a send still in flight for one entry can never land on, or restore a draft into, the next.
  if (inboxEntry !== undefined) {
    return (
      <InboxEntryRuntime
        key={inboxEntry?.requestId ?? ""}
        agentName={props.agentName}
        entry={inboxEntry}
        presenceSurface={props.presenceSurface}
      >
        {props.children}
      </InboxEntryRuntime>
    );
  }
  return <ChatSessionRuntime {...props} />;
}

const NEW_CHAT_PROJECT_STAMP_TIMEOUT_MS = 2_500;

/** A chat session's runtime: the session's own transcript through useChatSync, and its sends through chat.send. */
function ChatSessionRuntime({
  agentName,
  sessionKey,
  readOnly = false,
  composerDraftId,
  initialMessages,
  autoSendMessage,
  entryNavigationTarget,
  transformUserMessage,
  transformAssistantText,
  stripAssistantText,
  onToolComplete,
  onRunComplete,
  onChatStarted,
  presenceSurface = "webchat",
  itemWindow = false,
  children,
}: AgentRuntimeProviderProps) {
  const { setChatActive } = useSession();
  const gateway = useGateway();
  const {
    enabled: projectsEnabled,
    allProjects,
    scopeProjectId,
  } = useProject();
  const chatActiveFiredRef = useRef(false);
  // Only the send that starts the chat carries start-time sessionOverrides
  // (e.g. `runOn`); later ones wait until it has handed off to `submitMessage`,
  // or take its place if it failed before that.
  const takeStartTurn = useStartTurns(chatActiveFiredRef);
  const onChatStartedRef = useRef(onChatStarted);
  onChatStartedRef.current = onChatStarted;
  const [uploadProgress, setUploadProgress] = useState<ChatUploadProgressState>(idleUploadProgress);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const audioChunkSendChainRef = useRef<Promise<void>>(Promise.resolve());

  const chatModelSendRef = useChatModelSendRef();
  const chatStartedRef = useChatModelChatStartedRef();
  const chatSessionSettingsQueueRef = useChatModelSessionSettingsQueueRef();
  const chatSettingsWaitRef = useChatModelSettingsWaitRef();
  const chatSessionSettingsAppliedRef = useChatModelSessionSettingsAppliedRef();
  const chatSessionSettingsCancelRef = useChatModelSessionSettingsCancelRef();
  const chatSessionKeyRef = useChatModelSessionKeyRef();
  const {
    restoreModel,
    restorePinActor,
    restoreChatChoice,
    isModelPickPending,
    restoreSettings,
    restoreFallback,
    restoreRouteDecision,
    restoreTemporaryFallback,
    restoreRepinNotice,
    restoreAccountBilling,
    notifyRunState,
    activeModel,
    runOn,
    peekPendingSessionSettings,
    consumePendingSessionSettings,
    awaitPendingSessionSettings,
    heldPick,
    revertQueuedModel,
    confirmQueuedSettings,
  } = useChatModel();
  // The picks the send that is starting the chat left with; the chat's later ones are told from them.
  const sentPicksRef = useRef<Record<string, unknown>>({});

  const [baseNewKey] = useState(() => newChatSessionKey(agentName));
  const [startedNewKey, setStartedNewKey] = useState<string | null>(null);
  if (sessionKey && startedNewKey !== null) {
    setStartedNewKey(null);
  }
  // A harness agent's new chat starts on an `:acp:` key, which the runtime
  // refuses for `runOn: "arc"` (open-chat.ts:561-565). Switch an unsent new
  // chat to a regular `:aa:` key while Arc is picked, and lock the key once
  // the first turn is accepted so draining `runOn` never flips it back.
  const effectiveKey =
    sessionKey ??
    startedNewKey ??
    (runOn === "arc" && baseNewKey.includes(":acp:")
      ? baseNewKey.replace(":acp:", ":aa:")
      : baseNewKey);
  const draftId = composerDraftId ?? sessionKey ?? baseNewKey;
  // Whether this chat's agent runs on another instance, from the roster's
  // execution kind and never from the id. The session key's agent first: it is
  // the one the gateway resolves the send by.
  const roster = useAgentList();
  const chatAgentId = parseAgentIdFromKey(effectiveKey) ?? agentName;
  const chatAgent = roster.find((agent) => agent.id === chatAgentId);
  const remoteAgent = isRemoteAgent(chatAgent);
  // A chat another instance started with a LOCAL agent: a team chat, where the
  // owner of this instance talks to their agent and the other side sees only
  // what the agent sends them. The key's shape is the runtime's and is all the
  // page has; the agent must run here, which an imported one never does.
  const hostedChat = !remoteAgent && isA2aHostedSessionKey(effectiveKey);
  // WHERE THIS CHAT'S ATTACHMENTS ARE UPLOADED. An agent on another installation
  // has no workspace here, so a file for it goes into the DEFAULT agent's, which
  // is the one the gateway shares it from and the one a person opens to find what
  // that chat received. The gateway then offers it to the other instance.
  const uploadAgentId = remoteAgent ? (roster.find((agent) => agent.isDefault)?.id ?? agentName) : agentName;
  const stampNewChatProject = useCallback(async (signal?: AbortSignal) => {
    if (
      sessionKey ||
      !projectsEnabled ||
      allProjects ||
      !scopeProjectId ||
      scopeProjectId === DEFAULT_PROJECT_ID
    ) {
      return;
    }
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    const stampPromise = stampSessionProject(gateway, effectiveKey, scopeProjectId).catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(resolve, NEW_CHAT_PROJECT_STAMP_TIMEOUT_MS);
        if (signal) {
          onAbort = () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        void stampPromise.then(resolve, resolve);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
  }, [allProjects, effectiveKey, gateway, projectsEnabled, scopeProjectId, sessionKey]);
  // A send that waited its turn starts the chat as it is now: "Run on" may have moved the key meanwhile.
  const latestStartRef = useRef({ effectiveKey, stampNewChatProject });
  latestStartRef.current = { effectiveKey, stampNewChatProject };
  // Called only once the gateway has accepted the first turn, so a refused start keeps pending overrides (e.g. Run on)
  // and the unstarted picker intact for retry.
  const markChatStarted = useCallback((
    startedKey: string,
    sentPicks: Record<string, unknown>,
    appliedPicks?: readonly string[],
  ) => {
    chatActiveFiredRef.current = true;
    chatStartedRef.current = true;
    if (!sessionKey) {
      noteChatStarted(gateway, startedKey, sentRunOn(sentPicks));
      setStartedNewKey(startedKey);
      // An agent on another installation takes no picks, so there is none to write to its chat.
      if (remoteAgent) consumePendingSessionSettings();
      else consumePendingSessionSettings(sentPicks, startedKey, appliedPicks);
    }
    // These three re-render the page, so they wait until the composer's
    // clear and the message have committed together (see afterSendFlush).
    afterSendFlush(() => {
      setChatActive(true);
      onChatStartedRef.current?.(startedKey);
      // Operator actually started a chat with this agent -> record usage
      // (ranks the selector / agents page / quick-switch row). Fires once
      // per chat thanks to the chatActiveFiredRef guard.
      recordAgentUsage(gateway, parseAgentIdFromKey(startedKey) ?? agentName);
    });
  }, [agentName, chatStartedRef, consumePendingSessionSettings, gateway, remoteAgent, sessionKey, setChatActive]);

  // Another chat was opened: this one's box is gone, and only its saved draft can still take a message back.
  const leftRef = useRef(false);
  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);

  /**
   * A send's turn, once the chat's settings are where the person put them. Null when they could not be: the person has
   * been told, and the message must not go. A pick made after the first message left is written only once that message
   * is accepted, so a send behind it waits for that. A pick still being checked is in no settings yet, so it is waited
   * for first, also in a chat that has not started. If the first message is refused meanwhile, this one starts the chat.
   * Once the chat is left, a pick that waits for the first message can't be written, so a send that counts on it stops.
   */
  const takeSendTurn = useCallback(async (): Promise<StartTurn | null> => {
    const picksWait = () =>
      !sessionKey &&
      !remoteAgent &&
      !chatStartedRef.current &&
      hasNewerPicks(sentPicksRef.current, peekPendingSessionSettings());
    // Read as the message is sent: by its turn, behind other messages, a pick may have failed or the chat have started.
    const heldAtSend = heldPick();
    const waitedAtSend = picksWait();
    const turn = await takeStartTurn();
    let saved = heldAtSend ? await heldAtSend : true;
    const heldAtTurn = heldPick();
    if (heldAtTurn && !(await heldAtTurn)) saved = false;
    const held = heldAtSend !== null || heldAtTurn !== null;
    const waits = held || picksWait();
    if (saved && waits && !turn.isFirst && !sessionKey && !remoteAgent && !chatStartedRef.current) {
      await turn.afterStart();
      const heldSince = heldPick();
      if (heldSince) saved = await heldSince;
    }
    if (leftRef.current && (waits || waitedAtSend)) saved = false;
    // Read after a pick that was not saved too: a refusal the queue left there stops this message and not the next.
    const applied = !chatStartedRef.current || (await awaitPendingSessionSettings());
    if (saved && applied) return turn;
    turn.end();
    return null;
  }, [
    awaitPendingSessionSettings,
    chatStartedRef,
    heldPick,
    peekPendingSessionSettings,
    remoteAgent,
    sessionKey,
    takeStartTurn,
  ]);

  // Tell the runtime a viewer of this kind has the session open (feeds the
  // agent's standing [Active surfaces: ...] prompt line).
  //
  // A compact window says what it really is: a Sidekick chat window or the
  // extension's side panel, with the host environment it reported in its URL.
  // It replaces the default webchat viewer only -- a panel that named its own
  // surface (site-assist, forge) keeps it, since it is a viewer inside the
  // window rather than the window itself.
  const presentation = usePresentation();
  const sidekickSurface = isSidekickPresentation(presentation) ? presentation.surface : null;
  const surface = sidekickSurface && presenceSurface === "webchat" ? sidekickSurface : presenceSurface;
  // The tab the person is looking at, for a browser the extension pairs. Only
  // that surface reports one; everywhere else it is undefined, which leaves
  // the runtime's record alone rather than clearing it.
  const sidekickFrontTab = useSidekickFrontTab();
  useSurfacePresence(
    effectiveKey,
    surface,
    surface === sidekickSurface ? presentation.env : null,
    surface === sidekickSurface ? sidekickFrontTab : undefined,
  );

  // Convert SessionMessage[] to RawChatMessage[] for useChatSync seed
  const seedMessages: RawChatMessage[] | undefined = useMemo(() => {
    if (!initialMessages?.length) return undefined;
    return initialMessages.map((m) => ({
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
      // Carry seq / id / provider / model / usage / compaction so the seed paint keys (via
      // transcriptSeqs), footers (via model/usage) and dividers (via compaction)
      // identically to the polled fetch -- collapses the open-time remount,
      // footer pop-in, and compaction-divider flicker.
      messageId: m.id,
      transcriptSeqs: m.transcriptSeqs,
      provider: m.provider,
      model: m.model,
      usage: m.usage,
      compaction: m.compaction,
      replyToMessage: m.replyToMessage,
    }));
  }, [initialMessages]);

  // An explicitly-passed sessionKey means an existing (committed) session, so
  // the model picker should switch live rather than defer to a first message.
  useEffect(() => {
    if (sessionKey) chatStartedRef.current = true;
  }, [sessionKey, chatStartedRef]);

  // Wire the live session key so picker selections can sessions.patch directly.
  useEffect(() => {
    chatSessionKeyRef.current = readOnly ? null : effectiveKey ?? null;
    return () => {
      chatSessionKeyRef.current = null;
    };
  }, [effectiveKey, readOnly, chatSessionKeyRef]);

  // useChatSync fires this only after its authoritative post-run transcript
  // snapshot has been applied. Continue Listening uses the revision to avoid
  // mistaking the earlier isRunning=false transition for a settled reply.
  const [replyCompletionRevision, setReplyCompletionRevision] = useState(0);
  const handleRunComplete = useCallback((info: RunCompleteInfo) => {
    setReplyCompletionRevision((revision) => revision + 1);
    onRunComplete?.(info);
  }, [onRunComplete]);
  const rejectedDraftRestoreRef = useRef<(text: string) => void>(() => {});
  const handleInlineUserTurnRejected = useCallback((text: string) => {
    rejectedDraftRestoreRef.current(text);
  }, []);
  // The runtime's sentence for refusing the owner's message in a shared chat
  // whose agent is sandboxed, kept with the chat it was said about so another
  // chat never shows it.
  const [hostedOwnerRefusal, setHostedOwnerRefusal] = useState<{ sessionKey: string; sentence: string } | null>(null);

  const {
    messages,
    queuedMessages,
    queuedCount,
    awaitingBubbleItems = EMPTY_AWAITING_BUBBLES,
    isRunning,
    isCompacting,
    liveCompaction,
    replyStuck,
    sessionNotFound = false,
    damagedChat = null,
    isLoadingHistory,
    initialHistoryReady,
    seededFromRevisitCache,
    isQueuePaused,
    queuePauseReason,
    cliWaitReason = null,
    isQueueReconnecting = false,
    modelOverride,
    modelInitiatedBy,
    modelChosenBy,
    sessionThinkingLevel,
    sessionThinkingLevelIsOverride,
    sessionThinkingLevelSource,
    sessionRouteThinking,
    sessionFastMode,
    a2aRepliesAllowedUntil,
    cooldownWait,
    sessionModelFallback,
    sessionRouteDecision,
    sessionTemporaryFallback,
    sessionRepinNotice,
    notifyDirectSessionSettingsApplied,
    sessionAccountBilling,
    sessionSettingsRead = false,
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
  } = useChatSync(effectiveKey, {
    initialMessages: seedMessages,
    agentId: agentName || undefined,
    uploadAgentId: uploadAgentId || undefined,
    remoteAgent,
    hostedChat,
    itemWindow,
    transformAssistantText,
    stripAssistantText,
    onToolComplete,
    onRunComplete: handleRunComplete,
    onInlineUserTurnRejected: handleInlineUserTurnRejected,
    onHostedOwnerRefused: setHostedOwnerRefusal,
    onQueuedSessionSettingsRemoved: revertQueuedModel,
    onQueuedSessionSettingsApplied: confirmQueuedSettings,
  });

  const waitingForRemoteReply = useRemoteReplyWaiting({
    remoteAgent,
    messages,
    repliesAllowedUntil: a2aRepliesAllowedUntil,
  });
  const remoteReplyWaitingFor = waitingForRemoteReply
    ? (chatAgent?.name ?? chatAgentId)
    : null;
  const hostedChatView = useHostedChatView({
    hostedChat,
    sessionKey: effectiveKey,
    messages,
    agentName: chatAgent?.name ?? chatAgentId,
    agentSandboxed: chatAgent?.sandbox === true,
    ownerRefusal: hostedOwnerRefusal?.sessionKey === effectiveKey ? hostedOwnerRefusal.sentence : null,
  });
  // Any other chat reads its participants once somebody who is not the
  // operator speaks in it (a coding harness over MCP), so the card draws them
  // by their contact. A shared chat's view carries its own read.
  const chatSpeakers = useSessionSpeakers({
    enabled: !hostedChat,
    sessionKey: effectiveKey,
    messages,
    readOnOpen: false,
  });

  // The telephone calls in the loaded transcript, derived once here from the
  // full loaded list (not the windowed slice, so a call started before the
  // visible window still counts as live). The thread reads it from context;
  // the sidebar row, the header badge and the composer hint read the same
  // index by session key from the store.
  const telephonyCalls = useMemo(() => indexTelephonyCalls(messages), [messages]);
  const telephonyCallsCtx = useMemo<TelephonyCallsContextValue>(
    () => ({ sessionKey: effectiveKey, index: telephonyCalls }),
    [effectiveKey, telephonyCalls],
  );
  useEffect(() => {
    publishTelephonyCalls(effectiveKey, telephonyCalls);
  }, [effectiveKey, telephonyCalls]);
  useEffect(() => () => clearTelephonyCalls(effectiveKey), [effectiveKey]);

  const targetNavigationKey = entryNavigationKey(entryNavigationTarget ?? null);
  const requestedNavigationKey = targetNavigationKey
    ? `${sessionKey}\u0000${targetNavigationKey}`
    : "";
  const [storedEntryNavigation, setStoredEntryNavigation] = useState<ChatEntryNavigationState>(
    () => initialEntryNavigationState(entryNavigationTarget, requestedNavigationKey),
  );
  let entryNavigation = storedEntryNavigation;
  if (storedEntryNavigation.key !== requestedNavigationKey) {
    entryNavigation = initialEntryNavigationState(entryNavigationTarget, requestedNavigationKey);
    setStoredEntryNavigation(entryNavigation);
  }
  const requestedEntryId = entryNavigationTarget?.kind === "entry"
    ? entryNavigationTarget.entryId
    : undefined;
  const requestedEntryTs = entryNavigationTarget?.kind === "entry"
    ? entryNavigationTarget.entryTs
    : undefined;
  const entryWindowNavigationKeyRef = useRef(requestedNavigationKey);
  useLayoutEffect(() => {
    if (entryWindowNavigationKeyRef.current === requestedNavigationKey) return;
    entryWindowNavigationKeyRef.current = requestedNavigationKey;
    clearEntryWindow();
  }, [clearEntryWindow, requestedNavigationKey]);
  useEffect(() => {
    if (!requestedEntryId) return;
    const key = requestedNavigationKey;
    const target: EntryNavigationTarget = {
      kind: "entry",
      entryId: requestedEntryId,
      ...(requestedEntryTs === undefined ? {} : { entryTs: requestedEntryTs }),
    };
    let active = true;
    void loadEntryWindow({ entryId: requestedEntryId, entryTs: requestedEntryTs }).then((result) => {
      if (!active) return;
      setStoredEntryNavigation((current) =>
        current.key === key ? resolvedEntryNavigationState(key, target, result) : current,
      );
    });
    return () => {
      active = false;
    };
  }, [
    loadEntryWindow,
    requestedEntryId,
    requestedEntryTs,
    requestedNavigationKey,
  ]);

  // The chat in which Stop was pressed with nothing sent since. It goes by the press and the send, not by the message:
  // the saved message that takes the place of the one on screen can have another time and another id.
  const [stoppedChat, setStoppedChat] = useState<string | null>(null);
  const submitMessage = useCallback<ChatComposerCtx["sendMessage"]>(async (
    text,
    extraSystemPrompt,
    attachments,
    displayText,
    options,
  ) => {
    if (readOnly) return "refused";
    // In a task of its own, so the emptied composer never paints before the message (see afterSendFlush).
    afterSendFlush(() => setStoppedChat(null));
    return await sendMessage(text, extraSystemPrompt, attachments, displayText, options);
  }, [readOnly, sendMessage]);

  const chatIsOpen = useCallback(() => !leftRef.current && latestStartRef.current.effectiveKey === effectiveKey, [effectiveKey]);

  useEffect(() => {
    chatSessionSettingsQueueRef.current = readOnly ? null : enqueueSessionSettingsChange;
    chatSettingsWaitRef.current = readOnly ? null : settingsChangeMustQueue;
    chatSessionSettingsAppliedRef.current = readOnly ? null : notifyDirectSessionSettingsApplied;
    chatSessionSettingsCancelRef.current = readOnly ? null : cancelSessionSettingsChange;
    return () => {
      chatSessionSettingsQueueRef.current = null;
      chatSettingsWaitRef.current = null;
      chatSessionSettingsAppliedRef.current = null;
    };
  }, [
    chatSessionSettingsQueueRef,
    chatSettingsWaitRef,
    chatSessionSettingsAppliedRef,
    chatSessionSettingsCancelRef,
    enqueueSessionSettingsChange,
    settingsChangeMustQueue,
    notifyDirectSessionSettingsApplied,
    cancelSessionSettingsChange,
    readOnly,
  ]);

  // Hold a screen wake lock while the agent is replying: phones otherwise dim
  // and sleep mid-run, which suspends the tab and cut off long responses.
  // Desktop is left alone -- runs continue server-side there. Voice calls hold
  // their own lock for the whole call (VoiceOrb), independent of this one.
  const isMobile = useIsMobile();
  useWakeLock(isMobile && isRunning);

  // Auto-send a message once after mount. Two effects share one consumed-ref so
  // exactly one fires: the first handles the normal callers (skill-import drag-
  // drop, forge bootstrap, replay); the second handles `onlyWhenEmpty`, which
  // must wait for history and fire only on a genuinely empty session.
  const autoSendConsumedRef = useRef(false);
  const messagesLenRef = useRef(messages.length);
  messagesLenRef.current = messages.length;
  const queuedCountRef = useRef(queuedCount);
  queuedCountRef.current = queuedCount;
  const runAutoSend = useCallback(() => {
    if (readOnly || !autoSendMessage) return;
    if (typeof autoSendMessage === "string") {
      void submitMessage(autoSendMessage);
      return;
    }
    const sendPromise = submitMessage(
      autoSendMessage.text,
      autoSendMessage.extraSystemPrompt,
      undefined,
      autoSendMessage.displayText,
      {
        suppressPreview: autoSendMessage.suppressPreview,
        ...(autoSendMessage.sessionOverrides ? { sessionOverrides: autoSendMessage.sessionOverrides } : {}),
      },
    );
    const { onAccepted, onRefused } = autoSendMessage;
    if (!onAccepted && !onRefused) return;
    const startKey = latestStartRef.current.effectiveKey;
    void sendPromise.then(
      (outcome) => {
        const acceptedKey = latestStartRef.current.effectiveKey || startKey;
        if (outcome !== "refused" && acceptedKey) onAccepted?.(acceptedKey);
        else onRefused?.();
      },
      () => {
        onRefused?.();
      },
    );
  }, [autoSendMessage, readOnly, submitMessage]);

  // Normal callers: fire once, 150ms after mount. Deps deliberately EXCLUDE
  // isLoadingHistory/messages -- a history-load flip mid-window must not cancel
  // the armed timer (the cleanup would clear it and the re-run would early-out
  // on the latched consumed-ref, silently dropping the send).
  useEffect(() => {
    if (readOnly) return;
    if (!autoSendMessage || autoSendConsumedRef.current) return;
    if (typeof autoSendMessage === "object" && autoSendMessage.onlyWhenEmpty) return; // handled below
    autoSendConsumedRef.current = true;
    const timer = setTimeout(runAutoSend, 150);
    return () => clearTimeout(timer);
  }, [autoSendMessage, readOnly, runAutoSend]);

  // onlyWhenEmpty: wait for history to resolve, then fire only if the session
  // is empty. Re-runs when isLoadingHistory flips; reads the message count via a
  // ref so a later count change can't cancel the armed timer.
  useEffect(() => {
    if (readOnly) return;
    if (!autoSendMessage || autoSendConsumedRef.current) return;
    if (!(typeof autoSendMessage === "object" && autoSendMessage.onlyWhenEmpty)) return;
    if (isLoadingHistory) return;
    // "Empty" must count the browser outbox, not just delivered rows. A queued
    // or undelivered kickoff never enters the timeline, so a transcript-only
    // test reads the chat as empty and re-sends the same prompt on every
    // reload, stacking one queue row per reload against a chat that has not
    // started. A pending row means this prompt is already on its way.
    if (messagesLenRef.current > 0 || queuedCountRef.current > 0) {
      autoSendConsumedRef.current = true;
      return;
    }
    autoSendConsumedRef.current = true;
    const timer = setTimeout(runAutoSend, 150);
    return () => clearTimeout(timer);
  }, [autoSendMessage, readOnly, runAutoSend, isLoadingHistory]);

  // Wire system-card actions that submit a message (`/model <ref>`, continue) through this chat.
  useEffect(() => {
    if (readOnly) {
      chatModelSendRef.current = null;
      return;
    }
    chatModelSendRef.current = (text: string, displayText?: string) => {
      void submitMessage(text, undefined, undefined, displayText);
    };
    return () => { chatModelSendRef.current = null; };
  }, [submitMessage, chatModelSendRef, readOnly]);

  // Sync the session-level model override from the server into the picker.
  // First observation for a session keeps the old no-clobber rule (don't
  // overwrite a model the user already picked before history loaded). After
  // that, any CHANGE in the server value is authoritative -- the session
  // selection moved server-side (sticky fallback promotion, a switch from
  // another tab or device, an agent's own `models switch`, an un-pin made
  // elsewhere) and the picker must follow, a clear included: the old
  // `if (!modelOverride) return` meant an un-pin from another tab never
  // reached this one. One exception: while this tab shows a pick of its own
  // that the server has not answered for yet (drafted, or waiting for the
  // turn boundary), that pick stays on screen; its own reply settles it. And
  // a report of the pin the picker already shows confirms it: a new chat's
  // first-message pick gets no other confirmation. The rule and its tests
  // live in lib/sessionPinSync.ts.
  useServerPinSync({
    sessionKey: effectiveKey,
    serverPin: modelOverride,
    shown: activeModel,
    restoreModel,
    isPickPending: isModelPickPending,
  });
  // Who pinned the server's pin, for the chip: it describes that pin only, and
  // the chip shows it only while the picker shows that same pin.
  useEffect(() => {
    restorePinActor(modelOverride, modelInitiatedBy);
  }, [modelOverride, modelInitiatedBy, restorePinActor]);
  // What chose the model, from the chat's own record, with the chat's key: the
  // chip reads it for a pin, and the route is asked with that key.
  useEffect(() => {
    restoreChatChoice({
      sessionKey: effectiveKey,
      pin: modelOverride,
      chosenBy: modelChosenBy,
      settingsRead: sessionSettingsRead,
    });
  }, [effectiveKey, modelOverride, modelChosenBy, sessionSettingsRead, restoreChatChoice]);

  // Sync the session's effective effort/fast state from the server into the
  // picker (chat.activity now returns them). Server value is authoritative;
  // optimistic picks are corrected by their own patch responses anyway.
  // No fast mode from the server is also what a chat not read yet says. It is
  // passed on only once the server has named one for this chat: then it was
  // cleared (Auto picked the model, or the chat was reset).
  const reportedFastRef = useRef<{ key: string | null; fast: boolean | null }>({ key: null, fast: null });
  useEffect(() => {
    const reported = reportedFastRef.current;
    const fastCleared =
      sessionFastMode === null && reported.fast !== null && reported.key === (effectiveKey ?? null);
    reportedFastRef.current = { key: effectiveKey ?? null, fast: sessionFastMode };
    if (
      sessionThinkingLevel !== null ||
      sessionThinkingLevelIsOverride !== null ||
      sessionFastMode !== null ||
      fastCleared
    ) {
      restoreSettings({
        ...(sessionThinkingLevel !== null ? { thinkingLevel: sessionThinkingLevel } : {}),
        ...(sessionThinkingLevelIsOverride !== null
          ? { thinkingLevelIsOverride: sessionThinkingLevelIsOverride }
          : {}),
        // Where the level came from and the route's per-entry levels ride with
        // the level itself; an old runtime sends neither, and null then means
        // "not known" rather than "none".
        ...(sessionThinkingLevel !== null
          ? { thinkingLevelSource: sessionThinkingLevelSource, routeThinking: sessionRouteThinking }
          : {}),
        ...(sessionFastMode !== null || fastCleared ? { fastMode: sessionFastMode } : {}),
      });
    }
  }, [
    effectiveKey,
    sessionThinkingLevel,
    sessionThinkingLevelIsOverride,
    sessionThinkingLevelSource,
    sessionRouteThinking,
    sessionFastMode,
    restoreSettings,
  ]);

  // Sync the "selected X, running on Y" fallback notice into the picker chip.
  // Null clears it (fallback resolved / manual switch / session change).
  useEffect(() => {
    restoreFallback(sessionModelFallback);
  }, [sessionModelFallback, restoreFallback]);

  useEffect(() => {
    restoreRouteDecision?.(sessionRouteDecision);
  }, [sessionRouteDecision, restoreRouteDecision]);

  useEffect(() => {
    restoreTemporaryFallback?.(sessionTemporaryFallback);
  }, [sessionTemporaryFallback, restoreTemporaryFallback]);

  useEffect(() => {
    restoreRepinNotice?.(sessionRepinNotice);
  }, [sessionRepinNotice, restoreRepinNotice]);

  // How the chat's own accounts bill, for the chip's "Pay per use" note (T-cbf778d4a8f4).
  useEffect(() => {
    restoreAccountBilling(sessionAccountBilling);
  }, [sessionAccountBilling, restoreAccountBilling]);

  // Report run activity so a mid-run settings change shows its "applies next
  // turn" state until the next run picks it up.
  useEffect(() => {
    notifyRunState(isRunning);
  }, [isRunning, notifyRunState]);

  // Wire voice setup send function (sends with extraSystemPrompt + displayText).
  const voiceSendRef = useRef<VoiceSendFn | null>(null);
  useEffect(() => {
    if (readOnly) {
      voiceSendRef.current = null;
      return;
    }
    // The setup card's button can send a new chat's first message, which carries the picks like any other.
    const startWith = async (text: string, extraSystemPrompt: string, displayText: string) => {
      const turn = await takeSendTurn();
      if (!turn) return;
      try {
        const start = latestStartRef.current;
        const picks = turn.isFirst ? peekPendingSessionSettings() : {};
        if (turn.isFirst) sentPicksRef.current = picks;
        if (turn.isFirst) await start.stampNewChatProject();
        const outcome = await submitMessage(
          text,
          extraSystemPrompt,
          undefined,
          displayText,
          Object.keys(picks).length > 0 ? { sessionOverrides: picks } : undefined,
        );
        if (turn.isFirst && outcome !== "refused") {
          markChatStarted(start.effectiveKey, picks, appliedPicksOf(outcome));
        }
      } catch (error) {
        // The person has been told already; the picks stay for the next message.
        if (!(error instanceof SendPreAcceptError)) throw error;
      } finally {
        turn.end();
      }
    };
    voiceSendRef.current = (text: string, extraSystemPrompt: string, displayText: string) => {
      if (sessionKey) void submitMessage(text, extraSystemPrompt, undefined, displayText);
      else void startWith(text, extraSystemPrompt, displayText);
    };
    return () => { voiceSendRef.current = null; };
  }, [markChatStarted, peekPendingSessionSettings, readOnly, sessionKey, submitMessage, takeSendTurn]);

  // -------------------------------------------------------------------------
  // Message windowing -- only feed the last N messages into the runtime so
  // threads with hundreds/thousands of messages don't choke the DOM. The window
  // counts the rows that can draw: a chat can end in more rows for the model
  // alone than a whole window holds, and it would then open on nothing.
  // -------------------------------------------------------------------------
  const [windowSize, setWindowSize] = useState(INITIAL_WINDOW);
  const drawableMessages = useMemo(() => withoutModelOnlyRows(messages), [messages]);
  const totalMessages = drawableMessages.length;

  // When total messages changes (new messages arrive), keep the window at
  // least as large as it was so "load older" progress isn't lost.
  // But for brand-new sessions, reset to the initial window.
  const prevTotalRef = useRef(totalMessages);
  useEffect(() => {
    if (totalMessages < prevTotalRef.current) {
      // Session changed (fewer messages) -- reset window
      setWindowSize(INITIAL_WINDOW);
    }
    prevTotalRef.current = totalMessages;
  }, [totalMessages]);

  const navigationFocusEntryId = entryNavigation.state === "found"
    ? entryNavigation.resolvedTarget.entryId
    : entryNavigation.state === "summarised"
      ? entryNavigation.compaction.compactionEntryId
      : null;
  const navigationMessageIndex = navigationFocusEntryId
    ? messages.findIndex((message) =>
        message.compaction?.id === navigationFocusEntryId ||
        message.entryLocators?.some((locator) => locator.entryId === navigationFocusEntryId),
      )
    : -1;
  const navigationOwnsWindow = entryNavigation.state !== "idle";
  const windowedMessages = useMemo(() => {
    if (navigationOwnsWindow) {
      // A typed miss is its own screen state, never an excuse to display or
      // scroll to the unrelated tail. A resolved entry gets bounded context.
      if (navigationMessageIndex < 0) return [];
      const navigationWindowSize = Math.min(windowSize, INITIAL_WINDOW);
      if (messages.length <= navigationWindowSize) return messages;
      const desiredStart = Math.max(
        0,
        navigationMessageIndex - Math.floor(navigationWindowSize / 2),
      );
      const start = Math.min(desiredStart, messages.length - navigationWindowSize);
      return messages.slice(start, start + navigationWindowSize);
    }
    return sliceTailWindow(drawableMessages, windowSize);
  }, [drawableMessages, messages, navigationMessageIndex, navigationOwnsWindow, windowSize]);

  // "Older" exists either locally (within the loaded set, beyond the window) or
  // on the server (older pages not yet fetched via chat.history.page).
  const hasOlderMessages = !navigationOwnsWindow &&
    (windowSize < totalMessages || hasMoreOlder);
  const loadOlderMessages = useCallback(async (): Promise<boolean> => {
    if (windowSize < totalMessages) {
      // Reveal more already-loaded history first (no server round-trip).
      setWindowSize((prev) => Math.min(totalMessages, prev + WINDOW_STEP));
      return true;
    }
    // Window already covers everything loaded -- fetch an older page from the
    // server and widen by exactly the number it prepended. Older messages land
    // at the FRONT of the list, so the end-anchored window must grow by that
    // many to bring them into view.
    if (hasMoreOlder) {
      const added = await loadOlder();
      if (added > 0) setWindowSize((prev) => prev + added);
      return added > 0;
    }
    return false;
  }, [windowSize, totalMessages, hasMoreOlder, loadOlder]);

  // Convert raw messages to ThreadMessageLike for assistant-ui
  const threadMessages = useMemo(
    () => {
      // The compaction the tab shows from live signals while its entries are late
      // (hooks/useLiveCompaction.ts) joins the conversion as one more status row.
      const options = { liveCompaction };
      if (!chatDebug.enabled) return convertToThreadMessages(windowedMessages, options);
      // Phase 0 instrumentation: time the windowed conversion. Only the
      // windowed slice (INITIAL_WINDOW) is converted, so this isolates
      // client-side convert cost from the server round-trip.
      const t0 = Date.now();
      const out = convertToThreadMessages(windowedMessages, options);
      chatDebug.log("perf", "convert", { data: { windowed: windowedMessages.length, total: totalMessages, ms: Date.now() - t0 } },
        `${Date.now() - t0}ms · ${windowedMessages.length}/${totalMessages} msgs`);
      return out;
    },
    [windowedMessages, totalMessages, liveCompaction],
  );
  // Nothing loaded draws, and there is history before it: page back to a row that does, still loading meanwhile. Not in
  // a damaged chat: its card says what is wrong, and the runtime may answer its older pages as those of no chat at all.
  const pagingToDrawnRow =
    !damagedChat &&
    !isLoadingHistory &&
    messages.length > 0 &&
    threadMessages.length === 0 &&
    hasOlderMessages;
  usePageToDrawnRow({ needed: pagingToDrawnRow, loadedRows: messages.length, loadOlder: loadOlderMessages });
  const navigationTarget = useMemo(
    () => navigationFocusEntryId
      ? findThreadNavigationTargetByEntryId(threadMessages, navigationFocusEntryId)
      : null,
    [navigationFocusEntryId, threadMessages],
  );
  const messageWindowCtx = useMemo<MessageWindowCtx>(
    () => ({
      hasOlder: hasOlderMessages,
      loadOlder: loadOlderMessages,
      entryNavigation,
      navigationTarget,
    }),
    [
      entryNavigation,
      hasOlderMessages,
      loadOlderMessages,
      navigationTarget,
    ],
  );

  // The first authoritative snapshot is a baseline, never a playback event.
  // After that, select newly added autoplay sources independently by group.
  // Operator messages do not advance the agent-audio group, so an upload that
  // lands after an assistant clip cannot suppress its pending playback.
  // Reconcile during render so a session change cannot leak the previous
  // chat's targets through one committed frame.
  const latestAutoplaySourcesByGroup = useMemo(
    () => getLatestAutoplaySourcesByGroup(threadMessages),
    [threadMessages],
  );
  const autoplaySnapshot = {
    scopeKey: effectiveKey,
    historyReady: initialHistoryReady,
    sourcesByGroup: latestAutoplaySourcesByGroup,
  };
  const [audioAutoplayState, setAudioAutoplayState] = useState(
    () => createChatAudioAutoplayState(autoplaySnapshot),
  );
  const reconciledAudioAutoplayState = reconcileChatAudioAutoplayState(
    audioAutoplayState,
    autoplaySnapshot,
  );
  if (reconciledAudioAutoplayState !== audioAutoplayState) {
    setAudioAutoplayState(reconciledAudioAutoplayState);
  }
  const audioAutoplayTargets = useMemo(
    () => getChatAudioAutoplayTargets(reconciledAudioAutoplayState),
    [reconciledAudioAutoplayState],
  );
  // New event channel per chat. A voice reply from a chat that is being left
  // may finish after its React tree unmounts; keeping the channel scoped to the
  // session prevents that old completion from opening the new chat's mic.
  const audioPlaybackEvents = useMemo(
    () => createChatAudioPlaybackEvents(effectiveKey),
    [effectiveKey],
  );

  // Continue Listening follows completed replies, including text-only replies.
  // The first history snapshot is a baseline and active runs stay pending until
  // completion. Replies with fresh audio defer to the natural playback-ended
  // signal rather than opening the microphone over the agent's voice.
  const latestAssistantId = useMemo(() => {
    for (let index = threadMessages.length - 1; index >= 0; index -= 1) {
      const message = threadMessages[index];
      if (message.role === "assistant") return message.id ?? null;
    }
    return null;
  }, [threadMessages]);
  const replyContinuationSnapshot = {
    scopeKey: effectiveKey,
    historyReady: initialHistoryReady,
    isRunning,
    completionRevision: replyCompletionRevision,
    latestAssistantId,
    audioSource: audioAutoplayTargets[AGENT_AUDIO_AUTOPLAY_GROUP] ?? null,
  };
  const [replyContinuationState, setReplyContinuationState] = useState(
    () => createChatReplyContinuationState(replyContinuationSnapshot),
  );
  const reconciledReplyContinuationState = reconcileChatReplyContinuationState(
    replyContinuationState,
    replyContinuationSnapshot,
  );
  if (reconciledReplyContinuationState !== replyContinuationState) {
    setReplyContinuationState(reconciledReplyContinuationState);
  }
  const replyContinuationTarget = reconciledReplyContinuationState.target;
  useEffect(() => {
    if (!replyContinuationTarget) return;
    audioPlaybackEvents.emitReplyComplete(replyContinuationTarget);
  }, [audioPlaybackEvents, replyContinuationTarget]);

  // The restore below runs from callbacks the runtime itself owns, so it
  // cannot close over `runtime` (declared after). A ref keeps one restore
  // implementation for both callers rather than two that can drift.
  const runtimeRef = useRef<ReturnType<typeof useExternalStoreRuntime> | null>(null);
  /**
   * Put a message back in the composer, text and files, so nothing a user
   * typed or attached is lost when a send does not happen.
   *
   * Two callers: the settings-bounce path, which never sent; and an upload
   * failure, where the send died before anything became a pending (#537 --
   * offline, the message vanished and left an empty chat with only a toast).
   *
   * Restoring is not assumed to succeed. `addAttachment` rejects for a
   * missing adapter or a rejected type, and an attachment whose File was
   * stripped cannot be re-sent at all -- putting either back silently would
   * look like it worked and fail later, which is the failure this whole
   * surface keeps producing. Anything that cannot be restored is named.
   */
  const restoreDraftToComposer = useCallback(async (
    text: string,
    attachments: ReadonlyArray<{ file?: File; name?: string }> | undefined,
  ): Promise<void> => {
    // The composer empties in a task of its own. Put back before that, the text would still count as sent, and its saved
    // draft would stay deleted (ComposerDraftPersister in thread/composer.tsx).
    await new Promise<void>((resolve) => afterSendFlush(resolve));
    // Beside what is there: an earlier message that failed too, or one being typed.
    const left = leftRef.current;
    if (left) {
      if (text) keepMessageAsDraft(draftId, text);
    } else {
      const composer = runtimeRef.current?.thread.composer;
      const current = composer?.getState().text;
      if (text) composer?.setText(current ? `${current}\n\n${text}` : text);
    }
    const lost: string[] = [];
    for (const attachment of attachments ?? []) {
      const name = attachment.name ?? "An attachment";
      // Hand over the real File. `addAttachment` stores a File intact via the
      // adapter, but rebuilds anything else from a whitelist that drops
      // `file`; the upload step filters on `att.file`, so a restored
      // attachment without it is discarded with no error (#536).
      if (left || !attachment.file) {
        lost.push(name);
        continue;
      }
      try {
        await runtimeRef.current?.thread.composer.addAttachment(attachment.file);
      } catch {
        lost.push(name);
      }
    }
    if (lost.length > 0) {
      toast.error(
        lost.length === 1
          ? `"${lost[0]}" could not be put back in the draft. Attach it again before sending.`
          : `${lost.length} attachments could not be put back in the draft. Attach them again before sending.`,
      );
    }
  }, [draftId]);

  const handleStopRun = useCallback(() => {
    if (readOnly) return;
    // assistant-ui puts the stopped message back into an empty box to edit and resend. A person who pressed Stop did
    // not ask for that, so the box goes back to what it held. The library does it in the same call, right after this
    // handler returns, so a microtask undoes that and nothing else: text Arc puts back later (a refused send) stays.
    const composer = runtimeRef.current?.thread.composer;
    const kept = composer?.getState().text ?? "";
    queueMicrotask(() => {
      if (composer && composer.getState().text !== kept) composer.setText(kept);
    });
    setStoppedChat(effectiveKey);
    return cancelRun();
  }, [cancelRun, effectiveKey, readOnly]);

  const runtime: ReturnType<typeof useExternalStoreRuntime> = useExternalStoreRuntime({
    // Cast: our ThreadMessageLike carries a custom audio part shape that we
    // render ourselves; see identityConvertMessage above.
    messages: threadMessages as unknown as AuiThreadMessageLike[],
    isRunning,
    convertMessage: identityConvertMessage as unknown as (msg: AuiThreadMessageLike) => AuiThreadMessageLike,
    adapters: RUNTIME_ADAPTERS,
    onCancel: handleStopRun,
    onNew: async (message) => {
      if (readOnly) return;
      const turn = await takeSendTurn();
      if (!turn) {
        const text = message.content
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join("\n");
        await restoreDraftToComposer(text, message.attachments);
        return;
      }
      // Session-mode overrides (model/effort/fast/runOn/...) the user picked
      // before typing. Only the send that starts the chat carries them; the
      // ones behind it queue normally without `runOn`. Peek here and drain only
      // after `submitMessage` accepts so a refused start retries with the same
      // pick.
      const isFirstStartAttempt = turn.isFirst;
      const { effectiveKey, stampNewChatProject } = latestStartRef.current;
      const textParts = message.content.filter(
        (p): p is { type: "text"; text: string } => p.type === "text",
      );
      const rawText = textParts.map((p) => p.text).join("\n");
      const uploadAbort = new AbortController();
      uploadAbortRef.current = uploadAbort;
      let firstTurnOverrides: Record<string, unknown> | undefined;
      if (isFirstStartAttempt && !sessionKey) {
        const peeked = peekPendingSessionSettings();
        if (Object.keys(peeked).length > 0) firstTurnOverrides = peeked;
        sentPicksRef.current = peeked;
      }

      // Upload attachments to the agent workspace before sending so the
      // message can persist stable refs in chat history and survive reloads.
      const attachments: RpcAttachment[] = [];
      const attachmentRefs: ChatAttachmentRef[] = [];
      try {
        // Stamp the non-default project BEFORE the first start call (capped at
        // 2.5s and wired to uploadAbort so a slow stamp never stalls sending).
        if (isFirstStartAttempt) {
          await stampNewChatProject(uploadAbort.signal);
        }
        {
          const uploaded = await uploadComposerAttachments(
            message.attachments ?? [],
            uploadAbort,
          );
          attachments.push(...uploaded.attachments);
          attachmentRefs.push(...uploaded.attachmentRefs);
        }

        // Nothing attached through the paperclip needs runtime preprocessing.
        // Every file, images included, reaches the agent as a workspace path it
        // can open on demand, so none of it belongs in the LLM request. Only
        // the microphone recorder asks for the durable route, and it sets
        // `requireDurableOutbox` itself on its own send.
        // `typedInComposer`: this is the composer's own send, and a page's transform left the words as they were typed.
        const sendOptions = (typedInComposer: boolean): SendMessageOptions => ({
          ...(firstTurnOverrides ? { sessionOverrides: firstTurnOverrides } : {}),
          ...(typedInComposer ? { typedInComposer } : {}),
        });

        let submitPromise: Promise<SendOutcome>;
        if (transformUserMessage) {
          const transformed = transformUserMessage({
            text: rawText,
            sessionKey: effectiveKey,
            agentName,
          });
          const text =
            typeof transformed === "string" ? transformed : transformed.text;
          const messageText = appendAttachmentManifest(text, attachmentRefs);
          const displayText =
            typeof transformed === "string" ? rawText : transformed.displayText ?? rawText;
          const extraSystemPrompt =
            typeof transformed === "string"
              ? undefined
              : transformed.extraSystemPrompt?.trim() || undefined;
          try {
            (window as unknown as { __lastSend?: unknown }).__lastSend = {
              hasExtra: !!extraSystemPrompt,
              extraLen: extraSystemPrompt?.length ?? 0,
              extraHead: extraSystemPrompt?.slice(0, 200) ?? null,
              messagePreview: messageText.slice(0, 80),
            };
          } catch { /* ignore */ }
          submitPromise = submitMessage(
            messageText,
            extraSystemPrompt,
            attachments.length > 0 ? attachments : undefined,
            displayText,
            sendOptions(text === rawText),
          );
        } else {
          submitPromise = submitMessage(
            appendAttachmentManifest(rawText, attachmentRefs),
            undefined,
            attachments.length > 0 ? attachments : undefined,
            rawText,
            sendOptions(true),
          );
        }
        // Let `submitMessage`'s initial microtask (`prepareVoiceMediaAttachments`
        // with no voice jobs) enter `sendIdleAgentMessage` and set `isRunningRef`
        // before the next send queues behind it.
        void Promise.resolve()
          .then(() => Promise.resolve())
          .then(turn.handOff);
        // Refused, and shown in the chat: the picks stay for the next message.
        const outcome = await submitPromise;
        if (outcome === "refused") return;

        if (isFirstStartAttempt && !chatActiveFiredRef.current) {
          markChatStarted(effectiveKey, firstTurnOverrides ?? {}, appliedPicksOf(outcome));
        }
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }
        // Put the message back before reporting (#537). The upload runs before
        // anything becomes a pending send, so a failure here leaves no queue
        // row to retry and nothing else restores the draft: without this the
        // text and the files are simply gone, which is what an offline send
        // did -- an empty chat and a toast.
        await restoreDraftToComposer(rawText, message.attachments);
        if (!(error instanceof SendPreAcceptError)) {
          toast.error(describeChatAttachmentUploadError(error));
        }
        throw error;
      } finally {
        turn.end();
        uploadAbortRef.current = null;
        setUploadProgress(idleUploadProgress);
      }
    },
  });
  runtimeRef.current = runtime;
  rejectedDraftRestoreRef.current = (text) => {
    const currentText = runtime.thread.composer.getState().text;
    const restoredText = currentText ? `${currentText}\n\n${text}` : text;
    writeComposerDraft(draftId, restoredText);
    runtime.thread.composer.setText(restoredText);
  };

  // Audio recording: hand a small IndexedDB job reference to the durable chat
  // outbox. The outbox owns upload, ordering and server delivery from here.
  const uploadComposerAttachments = useComposerAttachmentUpload(gateway, uploadAgentId, setUploadProgress);

  const handleSendAudio = useCallback(async (
    recording: AudioRecordingResult,
    draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
  ) => {
    if (readOnly) throw new Error("This chat is read-only, so the voice note was not sent.");
    const turn = await takeSendTurn();
    if (!turn) {
      throw new Error("The voice note is still saved, but the chat settings were not ready. Try sending it again.");
    }
    // Peek deferred overrides only for the send that starts the chat; drain and
    // mark started only once accepted so a refused voice send retries with the
    // same pick, while the ones behind it queue without `runOn`.
    const isFirstStartAttempt = turn.isFirst;
    const { effectiveKey, stampNewChatProject } = latestStartRef.current;
    let firstTurnOverrides: Record<string, unknown> | undefined;
    if (isFirstStartAttempt && !sessionKey) {
      const peeked = peekPendingSessionSettings();
      if (Object.keys(peeked).length > 0) firstTurnOverrides = peeked;
      sentPicksRef.current = peeked;
    }

    const audioUploadAbort = new AbortController();
    uploadAbortRef.current = audioUploadAbort;
    try {
      const store = getVoiceMediaStore();
      await store.open();
      const mimeType = recording.blob.type || "audio/webm";
      const ext = mimeType.includes("mp4") ? "m4a" : "webm";
      const fileName = `recording-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
      // Before a new chat starts, switching Run on between Arc and the agent's
      // harness toggles `effectiveKey` between `baseNewKey` (`:acp:`) and its
      // `:aa:` twin. Allow retrying a voice note recorded on the twin key by
      // rebinding its job to `effectiveKey`, while still refusing any foreign chat.
      const arcTwinKey = baseNewKey.includes(":acp:")
        ? baseNewKey.replace(":acp:", ":aa:")
        : baseNewKey;
      const isOwnChatKey = (candidate: string | undefined): boolean => {
        if (!candidate) return true;
        if (candidate === effectiveKey) return true;
        return !sessionKey && !chatStartedRef.current && (candidate === baseNewKey || candidate === arcTwinKey);
      };
      if (recording.sessionKey && !isOwnChatKey(recording.sessionKey)) {
        throw new Error(
          "This saved voice note belongs to another chat. Return to that chat to send it.",
        );
      }
      const rawOwner = recording.ownerId?.trim();
      const recordingOwnerId = rawOwner && !isOwnChatKey(rawOwner) ? rawOwner : draftId;
      let jobId = recording.jobId;
      let supersededJobId: string | undefined;
      if (jobId) {
        const existing = await store.getJob(jobId);
        let completeForThisChat = Boolean(
          existing
          && existing.ownerId === recordingOwnerId
          && existing.sessionKey === effectiveKey
          && existing.chunkCount > 0
          && existing.byteLength === recording.blob.size,
        );
        if (completeForThisChat) {
          try {
            completeForThisChat = (await store.reconstructBlob(jobId)).size === recording.blob.size;
          } catch {
            completeForThisChat = false;
          }
        }
        if (completeForThisChat) {
          await store.checkpointJob(jobId, {
            status: "ready",
            durationMs: recording.durationMs,
          });
        } else {
          if (existing && isOwnChatKey(existing.sessionKey)) supersededJobId = existing.id;
          jobId = undefined;
        }
      }
      if (!jobId) {
        const job = await store.createJob({
          ownerId: recordingOwnerId,
          sessionKey: effectiveKey,
          mimeType,
          fileName,
        });
        jobId = job.id;
        await store.finaliseJob(jobId, { sequence: 0, blob: recording.blob });
        await store.checkpointJob(jobId, {
          status: "ready",
          durationMs: recording.durationMs,
        });
        if (supersededJobId) {
          await store.deleteJob(supersededJobId).catch(() => undefined);
        }
      }
      recording.jobId = jobId;
      recording.ownerId = recordingOwnerId;
      recording.sessionKey = effectiveKey;
      const attachment: RpcAttachment = {
        mimeType,
        fileName,
        size: recording.blob.size,
        localVoiceJobId: jobId,
        origin: "voice-recorder",
      };
      // #536: anything attached before the recording started travels WITH the
      // voice note, in one turn. It used to stay in the draft and go out on the
      // next ordinary submit, so the model answered the speech without the files
      // and then received them, out of context, a turn later. Deferred rather
      // than dropped, which reads worse -- the reply looks like the files were
      // ignored.
      //
      // Uploaded through the same step the text path uses, and BEFORE the single
      // submitMessage below, so the turn's shape and its first-turn handling are
      // untouched: same call, same options, one more entry in the array.
      // Same shape as onNew's upload above, for one reason that bites and one
      // that is housekeeping.
      //
      // The finally is the one that bites: setUploadProgress(idleUploadProgress)
      // is the ONLY clear, and without it a failed voice upload leaves the
      // progress row on screen indefinitely.
      //
      // Publishing the controller on uploadAbortRef is consistency, not a fix:
      // nothing currently reads that ref. Cancel works today through the
      // `cancel` closure uploadComposerAttachments puts on the progress state,
      // which captures this controller directly. The ref is assigned here so the
      // voice path matches the text path and a future reader gets both, rather
      // than silently working for one.
      if (isFirstStartAttempt) {
        await stampNewChatProject(audioUploadAbort.signal);
      }
      let draftUploads: { attachments: RpcAttachment[] } = { attachments: [] };
      if (draftAttachments?.length) {
        try {
          draftUploads = await uploadComposerAttachments(draftAttachments, audioUploadAbort);
        } finally {
          setUploadProgress(idleUploadProgress);
        }
      }

      const outcome = await submitMessage(
        "",
        undefined,
        [...draftUploads.attachments, attachment],
        "Voice note",
        {
          requireDurableOutbox: true,
          ...(firstTurnOverrides ? { sessionOverrides: firstTurnOverrides } : {}),
        },
      );
      if (outcome === "refused") return;

      if (isFirstStartAttempt && !chatActiveFiredRef.current) {
        chatActiveFiredRef.current = true;
        chatStartedRef.current = true;
        if (!sessionKey) {
          noteChatStarted(gateway, effectiveKey, sentRunOn(firstTurnOverrides));
          setStartedNewKey(effectiveKey);
          if (remoteAgent) consumePendingSessionSettings();
          else consumePendingSessionSettings(firstTurnOverrides ?? {}, effectiveKey, appliedPicksOf(outcome));
        }
        setChatActive(true);
        onChatStartedRef.current?.(effectiveKey);
        recordAgentUsage(gateway, parseAgentIdFromKey(effectiveKey) ?? agentName);
      }
    } finally {
      turn.end();
      if (uploadAbortRef.current === audioUploadAbort) {
        uploadAbortRef.current = null;
      }
    }
  }, [
    baseNewKey,
    draftId,
    gateway,
    submitMessage,
    setChatActive,
    sessionKey,
    peekPendingSessionSettings,
    consumePendingSessionSettings,
    chatStartedRef,
    remoteAgent,
    takeSendTurn,
    readOnly,
    agentName,
    uploadComposerAttachments,
  ]);

  // Streaming audio chunks append in order without interrupting the agent. The
  // final chunk goes through the durable session-input queue so the recording
  // starts exactly one turn, even across a runtime restart.
  const handleSendAudioChunk = useCallback(async (blob: Blob, meta: { seq: number; isFinal: boolean }) => {
    if (readOnly) return;
    if (!chatActiveFiredRef.current) {
      chatActiveFiredRef.current = true;
      setChatActive(true);
      onChatStartedRef.current?.(effectiveKey);
      recordAgentUsage(gateway, parseAgentIdFromKey(effectiveKey) ?? agentName);
      stampNewChatProject();
      // Streaming voice has its own model config; just leave defer-mode so the
      // picker switches to live switching once the session is active.
      chatStartedRef.current = true;
    }
    const appendChunk = async () => {
      const mimeType = blob.type || "audio/webm";
      const ext = mimeType.includes("mp4") ? "m4a" : "webm";
      const finalTag = meta.isFinal ? "-final" : "";
      const fileName = `chunk-${String(meta.seq).padStart(4, "0")}${finalTag}-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
      const ref = await uploadChatAttachment(gateway, agentName, {
        fileName,
        mimeType,
        file: blob,
      });
      const voiceRef: ChatAttachmentRef = { ...ref, origin: "voice-recorder" };

      const res = await gateway.request("chat.appendMessage", {
        sessionKey: effectiveKey,
        role: "user",
        message: appendAttachmentManifest("", [voiceRef]),
        displayText: "Voice note",
        idempotencyKey: `audio-chunk:${fileName}`,
        startTurn: meta.isFinal,
      });
      if (!res.ok) {
        const errMsg =
          (res.error as { message?: string } | undefined)?.message
          ?? (res.payload as { message?: string } | undefined)?.message
          ?? "Failed to append audio chunk to the session transcript";
        throw new Error(errMsg);
      }
    };

    const next = audioChunkSendChainRef.current.then(appendChunk, appendChunk);
    audioChunkSendChainRef.current = next.catch(() => {});
    return next;
  }, [agentName, effectiveKey, gateway, setChatActive, chatStartedRef, stampNewChatProject, readOnly]);

  const chatComposerCtx = useMemo<ChatComposerCtx>(() => ({
    sessionKey: effectiveKey,
    draftId,
    agentName,
    queuedMessages,
    queuedCount,
    isQueuePaused,
    queuePauseReason,
    cliWaitReason,
    isQueueReconnecting,
    removeQueuedMessage: readOnly ? ignoreChatMutation : removeQueuedMessage,
    updateQueuedMessage: readOnly ? ignoreAsyncChatMutation : updateQueuedMessage,
    moveQueuedMessage: readOnly ? ignoreChatMutation : moveQueuedMessage,
    clearQueuedMessages: readOnly ? ignoreChatMutation : clearQueuedMessages,
    editingQueuedId,
    startEditingQueued: readOnly ? ignoreChatMutation : startEditingQueued,
    stopEditingQueued: readOnly ? ignoreChatMutation : stopEditingQueued,
    pauseQueue: readOnly ? ignoreChatMutation : pauseQueue,
    resumeQueue: readOnly ? ignoreChatMutation : resumeQueue,
    stoppedSinceSend: stoppedChat === effectiveKey,
    runOnBlocked: Boolean(readOnly || remoteAgent || hostedChat),
    isDraft: !sessionKey && startedNewKey === null,
    sendMessage: submitMessage,
    readOnly,
    chatIsOpen,
  }), [
    effectiveKey,
    draftId,
    agentName,
    queuedMessages,
    queuedCount,
    isQueuePaused,
    queuePauseReason,
    cliWaitReason,
    isQueueReconnecting,
    removeQueuedMessage,
    updateQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    editingQueuedId,
    startEditingQueued,
    stopEditingQueued,
    pauseQueue,
    resumeQueue,
    stoppedChat,
    remoteAgent,
    hostedChat,
    submitMessage,
    chatIsOpen,
    readOnly,
    sessionKey,
    startedNewKey,
  ]);

  const chatHistoryState = useMemo<ChatHistoryState>(() => ({
    loading: isLoadingHistory || pagingToDrawnRow,
    messageCount: messages.length,
    drawnMessageCount: threadMessages.length,
    historyKey: effectiveKey,
    seededFromRevisitCache,
    // Only surface a missing-chat state for an explicitly opened session (not a
    // blank New Chat landing page whose client-minted key has not sent yet).
    sessionNotFound: sessionNotFound && Boolean(sessionKey),
    damagedChat,
  }), [damagedChat, effectiveKey, isLoadingHistory, messages.length, pagingToDrawnRow, seededFromRevisitCache, sessionKey, sessionNotFound, threadMessages.length]);

  const awaitingDrawnRows = useMemo<readonly QueuedChatMessagePreview[]>(() => {
    if (awaitingBubbleItems.length === 0) return EMPTY_AWAITING_BUBBLES;
    const inSlice = awaitingBubbleItems.filter((row) => hasThreadBubble(threadMessages, row.id));
    return inSlice.length === 0 ? EMPTY_AWAITING_BUBBLES : inSlice;
  }, [awaitingBubbleItems, threadMessages]);

  return (
    <ChatRuntimeContextStack
      runtime={runtime}
      onSendAudio={handleSendAudio}
      onSendAudioChunk={handleSendAudioChunk}
      voiceSendRef={voiceSendRef}
      uploadProgress={uploadProgress}
      chatComposerCtx={chatComposerCtx}
      awaitingDrawnRows={awaitingDrawnRows}
      messageWindowCtx={messageWindowCtx}
      chatHistoryState={chatHistoryState}
      isCompacting={isCompacting}
      presenceSurface={presenceSurface}
      remoteAgent={remoteAgent}
      remoteReplyWaitingFor={remoteReplyWaitingFor}
      replyWaitingLabel={cliWaitReason === "other_chat" ? WAITING_FOR_OTHER_CHAT.label : null}
      cooldownWait={readOnly || isRunning ? null : cooldownWait}
      replyStuck={replyStuck}
      isRunning={isRunning}
      hostedChatView={hostedChatView}
      speakerContacts={chatSpeakers.contacts}
      readOnly={readOnly}
      audioAutoplayTargets={audioAutoplayTargets}
      audioPlaybackEvents={audioPlaybackEvents}
      telephonyCallsCtx={telephonyCallsCtx}
    >
      {children}
    </ChatRuntimeContextStack>
  );
}
