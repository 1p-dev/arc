/**
 * The chat runtime's entry mode (AgentRuntimeProvider's `inboxEntry`): the real Thread and composer over an Inbox
 * entry's own thread, with every send answering that entry.
 *
 * Trust rule: the only way out of this runtime is `operator.replyToRequest` with the entry's requestId. The chat
 * session's runtime (useChatSync: chat.send, the browser outbox, the composer queue, chat.appendMessage) is never
 * mounted here, so nothing can fall back to it. An entry with no requestId has no sender, and every send path throws
 * instead of sending anywhere else.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";
import { useExternalStoreRuntime } from "@assistant-ui/react";
import { useAuiState } from "@assistant-ui/store";
import type { ThreadMessageLike as AuiThreadMessageLike } from "@assistant-ui/react";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useInboxApi, type InboxReplyResult } from "@/gateway/inboxApi";
import type { VoiceSendFn } from "@/contexts/VoiceSendContext";
import type { AudioRecordingResult } from "@/hooks/useAudioRecorder";
import type { PresenceSurface } from "@/hooks/useSurfacePresence";
import { convertToThreadMessages, type RawChatMessage, type ThreadMessageLike } from "@/lib/message-converter";
import { ChatAttachmentAdapter } from "@/lib/chat-attachment-adapter";
import {
  describeChatAttachmentUploadError,
  uploadChatAttachment,
  type ChatAttachmentRef,
} from "@/lib/chat-attachment-store";
import {
  createChatAudioPlaybackEvents,
  type ChatAudioAutoplayTargetsContext,
} from "@/lib/chat-audio-autoplay";
import type { ChatSpeakerContactsContext } from "@/components/chat/chat-speakers-context";
import type { TelephonyCallsContextValue } from "@/components/assistant-ui/thread/contexts";
import { indexTelephonyCalls } from "@/lib/telephony-calls";
import { getVoiceMediaStore } from "@/lib/voice-media-store";
import type { ReplyWork } from "@/lib/inbox/reply-work";
import { WAITING_ITS_TURN } from "@/lib/queue-wait-words";
import { ReplyWaitingLabelContext } from "@/components/assistant-ui/thread/reply-waiting-label";
import {
  ChatRuntimeContextStack,
  useComposerAttachmentUpload,
  type ChatComposerCtx,
  type ChatHistoryState,
  type ChatUploadProgressState,
  type MessageWindowCtx,
} from "@/components/assistant-ui/AgentRuntimeProvider";

const attachmentAdapter = new ChatAttachmentAdapter();
const RUNTIME_ADAPTERS = { attachments: attachmentAdapter };
const identityConvertMessage = (msg: ThreadMessageLike): ThreadMessageLike => msg;
const idleUploadProgress: ChatUploadProgressState = { active: false, label: "", value: 0, canCancel: false };
const ignore = () => {};
const ignoreAsync = async () => false;
const IDLE_NAVIGATION: MessageWindowCtx["entryNavigation"] = { key: "", state: "idle" };
const NO_SPEAKERS: ComponentProps<typeof ChatSpeakerContactsContext.Provider>["value"] = new Map();
const NO_AUTOPLAY: ComponentProps<typeof ChatAudioAutoplayTargetsContext.Provider>["value"] = {};

/** The words a refused send shows: nothing left this page. */
export const ENTRY_SEND_REFUSED = "This entry can't take a reply here, so nothing was sent.";

export type InboxEntryRuntimeSource = {
  /** The entry every send answers. Blank means no sender: every send path throws. */
  requestId: string;
  /** The entry's thread as chat rows: its opening body, then what was said about it (lib/inbox/inbox-entry-thread). */
  messages: RawChatMessage[];
  /** True until the entry's thread has been read once. */
  loading: boolean;
  /**
   * The agent is working on a reply sent here (lib/inbox/reply-work): the thread runs, as a chat does, with the chat's
   * working sign; "waiting" says the reply waits behind the agent's other work. Null or absent: nothing is running.
   */
  working?: ReplyWork | null;
  /** Told after each reply the server accepted, so the entry reads its thread again. */
  onReplied?: (result: InboxReplyResult) => void;
  /** Told the composer's words as they change (typed, dictated, cleared by a send), so the entry knows a draft is there. */
  onDraft?: (text: string) => void;
};

/** Hands the composer's words to the entry as they change: the composer's own state, kept after it is hidden. */
function DraftWatch({ onDraft }: { onDraft: (text: string) => void }) {
  const text = useAuiState((s) => s.composer.text);
  const latest = useRef(onDraft);
  latest.current = onDraft;
  useEffect(() => {
    latest.current(text);
  }, [text]);
  return null;
}

/**
 * A reply shown before the entry's thread carries it. `sentId` is the reply's message id once the server accepted it
 * (the thread names the operator's message by it), `undefined` while the send is in flight, and `null` when the
 * server gave none.
 */
type PendingReply = { key: string; sentId: string | null | undefined; row: RawChatMessage };

/** The row id an operator's reply has in the entry's thread (lib/inbox/inbox-entry-thread `entryThreadRows`). */
function threadMessageId(sentId: string): string {
  return `inbox-thread:${sentId}`;
}

type ReplyInput = { message: string; attachments: ChatAttachmentRef[]; displayText: string };

let replySeq = 0;
function newIdempotencyKey(requestId: string): string {
  replySeq += 1;
  const rand = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${replySeq}`;
  return `inbox-reply:${requestId}:${rand}`.slice(0, 128);
}

/** The draft's words as one string. */
function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

export function InboxEntryRuntime({
  agentName,
  entry,
  presenceSurface = "webchat",
  children,
}: {
  /** The agent the entry's reply goes to: attachments are uploaded into its workspace, as in its chat. */
  agentName: string;
  entry: InboxEntryRuntimeSource | null;
  presenceSurface?: PresenceSurface | null;
  children: ReactNode;
}) {
  const gateway = useGateway();
  const inboxApi = useInboxApi();
  const requestId = typeof entry?.requestId === "string" ? entry.requestId.trim() : "";
  const scopeKey = `inbox-entry:${requestId}`;
  const [uploadProgress, setUploadProgress] = useState<ChatUploadProgressState>(idleUploadProgress);
  const uploadComposerAttachments = useComposerAttachmentUpload(gateway, agentName, setUploadProgress);
  const entryRef = useRef(entry);
  entryRef.current = entry;

  // A sent reply shows from the moment it is sent until the entry's own thread carries it. The thread holds a reply
  // only once its queued turn is written, which can be long after the send (a busy agent), so the row is kept by the
  // reply's own id, never dropped on a re-read that does not have it yet: that made a sent message vanish, then
  // reappear when the turn landed.
  const [pending, setPending] = useState<PendingReply[]>([]);
  const threadIds = useMemo(() => new Set((entry?.messages ?? []).map((m) => m.messageId)), [entry?.messages]);
  const [seenMessages, setSeenMessages] = useState(entry?.messages);
  let pendingNow = pending;
  if (seenMessages !== entry?.messages) {
    // A new read: drop what it now carries, and any reply the server gave no id for (only a read can show it).
    const kept = pending.filter((p) => p.sentId === undefined || (p.sentId !== null && !threadIds.has(threadMessageId(p.sentId))));
    setSeenMessages(entry?.messages);
    if (kept.length !== pending.length) {
      pendingNow = kept;
      setPending(kept);
    }
  }
  const pendingRows = useMemo(() => pendingNow.map((p) => p.row), [pendingNow]);

  /**
   * The one sender. Every send path below ends here, and nothing here can reach a chat: it answers the entry
   * through `operator.replyToRequest`, or throws.
   */
  const sendReply = useCallback(
    async ({ message, attachments, displayText }: ReplyInput): Promise<void> => {
      const id = requestId;
      if (!id) throw new Error(ENTRY_SEND_REFUSED);
      if (!message.trim() && attachments.length === 0) return;
      const idempotencyKey = newIdempotencyKey(id);
      // Shown at once, as the chat shows a message it is sending; taken back if the send is refused.
      const row: RawChatMessage = {
        role: "user",
        content: displayText || message,
        createdAt: new Date(),
        messageId: `inbox-reply-pending:${idempotencyKey}`,
      };
      setPending((current) => [...current, { key: idempotencyKey, sentId: undefined, row }]);
      const res = await inboxApi.reply({ requestId: id, message, attachments, idempotencyKey });
      if (!res.ok || !res.payload) {
        setPending((current) => current.filter((p) => p.key !== idempotencyKey));
        throw new Error(res.message || "Could not send your reply.");
      }
      const sentId = typeof res.payload.userMessageId === "string" && res.payload.userMessageId ? res.payload.userMessageId : null;
      setPending((current) => current.map((p) => (p.key === idempotencyKey ? { ...p, sentId } : p)));
      entryRef.current?.onReplied?.(res.payload);
    },
    [inboxApi, requestId],
  );

  const messages = useMemo(
    () => (pendingRows.length > 0 ? [...(entry?.messages ?? []), ...pendingRows] : (entry?.messages ?? [])),
    [entry?.messages, pendingRows],
  );
  const threadMessages = useMemo(() => convertToThreadMessages(messages), [messages]);

  const runtimeRef = useRef<ReturnType<typeof useExternalStoreRuntime> | null>(null);
  const restoreDraft = useCallback(async (text: string, attachments: ReadonlyArray<{ file?: File; name?: string }> | undefined) => {
    runtimeRef.current?.thread.composer.setText(text);
    for (const attachment of attachments ?? []) {
      if (!attachment.file) continue;
      try {
        await runtimeRef.current?.thread.composer.addAttachment(attachment.file);
      } catch {
        toast.error(`"${attachment.name ?? "An attachment"}" could not be put back in the draft. Attach it again before sending.`);
      }
    }
  }, []);

  // The agent works on a reply: the thread runs, so it draws the chat's working sign (the ribbons, and the progress
  // line on the reply to come). There is still no `onCancel`: Stop stays hidden, as a reply is an answer to wait for.
  const working = entry?.working ?? null;
  const isRunning = working !== null;
  const runtime: ReturnType<typeof useExternalStoreRuntime> = useExternalStoreRuntime({
    messages: threadMessages as unknown as AuiThreadMessageLike[],
    isRunning,
    convertMessage: identityConvertMessage as unknown as (msg: AuiThreadMessageLike) => AuiThreadMessageLike,
    adapters: RUNTIME_ADAPTERS,
    onNew: async (message) => {
      const rawText = textOf(message.content as ReadonlyArray<{ type: string; text?: string }>);
      const uploadAbort = new AbortController();
      try {
        if (!requestId) throw new Error(ENTRY_SEND_REFUSED);
        const uploaded = await uploadComposerAttachments(message.attachments ?? [], uploadAbort);
        await sendReply({ message: rawText, attachments: uploaded.attachmentRefs, displayText: rawText });
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
        // Nothing was sent: put the words and files back, as the chat does (#537), and say why. Not rethrown: the
        // composer's send has no caller to hand it to, so it would only surface as an unhandled rejection.
        await restoreDraft(rawText, message.attachments);
        toast.error(error instanceof Error && error.message ? error.message : describeChatAttachmentUploadError(error));
      } finally {
        setUploadProgress(idleUploadProgress);
      }
    },
  });
  runtimeRef.current = runtime;

  // A voice note: the recording and anything in the draft go in one reply, uploaded as the chat uploads them.
  const handleSendAudio = useCallback(async (
    recording: AudioRecordingResult,
    draftAttachments?: ReadonlyArray<{ file?: File; name?: string; contentType?: string }>,
  ) => {
    if (!requestId) throw new Error(ENTRY_SEND_REFUSED);
    // A saved recording kept for another chat or entry is sent only from there, as the chat's own voice path rules.
    if ((recording.sessionKey && recording.sessionKey !== scopeKey) || (recording.ownerId && recording.ownerId !== scopeKey)) {
      throw new Error("This saved voice note belongs to another chat. Return to it to send it.");
    }
    const uploadAbort = new AbortController();
    try {
      const drafts = draftAttachments?.length
        ? await uploadComposerAttachments(draftAttachments, uploadAbort)
        : { attachmentRefs: [] as ChatAttachmentRef[] };
      const mimeType = recording.blob.type || "audio/webm";
      const ext = mimeType.includes("mp4") ? "m4a" : "webm";
      const fileName = `recording-${new Date().toISOString().replace(/[:.]/g, "-")}.${ext}`;
      const ref = await uploadChatAttachment(gateway, agentName, { fileName, mimeType, file: recording.blob, signal: uploadAbort.signal });
      const voiceRef: ChatAttachmentRef = { ...ref, origin: "voice-recorder" };
      await sendReply({ message: "", attachments: [...drafts.attachmentRefs, voiceRef], displayText: "Voice note" });
      // Sent: the recorder's saved copy goes, as the chat's outbox clears it, or reopening the entry would offer the
      // same note again. Best effort: a failed delete costs a stale recovery, never a second send.
      if (recording.jobId) await getVoiceMediaStore().deleteJob(recording.jobId).catch(() => undefined);
    } finally {
      setUploadProgress(idleUploadProgress);
    }
  }, [agentName, gateway, requestId, scopeKey, sendReply, uploadComposerAttachments]);

  // Streaming voice appends to a chat's transcript; an entry has none, so it is refused rather than sent elsewhere.
  const handleSendAudioChunk = useCallback(async () => {
    throw new Error(ENTRY_SEND_REFUSED);
  }, []);

  // A press that sends words (a card, a system card's /model) answers the entry too.
  const sendMessage = useCallback<ChatComposerCtx["sendMessage"]>(async (text, _extraSystemPrompt, attachments, displayText) => {
    if (attachments && attachments.some((attachment) => !attachment.workspaceId || !attachment.path)) {
      throw new Error(ENTRY_SEND_REFUSED);
    }
    const refs: ChatAttachmentRef[] = (attachments ?? []).map((attachment) => ({
      workspaceId: attachment.workspaceId as string,
      path: attachment.path as string,
      fileName: attachment.fileName ?? "attachment",
      mimeType: attachment.mimeType,
      size: attachment.size ?? 0,
      ...(attachment.origin ? { origin: attachment.origin } : {}),
    }));
    await sendReply({ message: text, attachments: refs, displayText: displayText ?? text });
  }, [sendReply]);

  // Voice setup sends its prompt to a chat; an entry takes no setup turn.
  const voiceSendRef = useRef<VoiceSendFn | null>(null);

  const chatComposerCtx = useMemo<ChatComposerCtx>(() => ({
    sessionKey: scopeKey,
    draftId: scopeKey,
    agentName,
    queuedMessages: [],
    queuedCount: 0,
    isQueuePaused: false,
    queuePauseReason: null,
    isQueueReconnecting: false,
    removeQueuedMessage: ignore,
    updateQueuedMessage: ignoreAsync,
    moveQueuedMessage: ignore,
    clearQueuedMessages: ignore,
    editingQueuedId: null,
    startEditingQueued: ignore,
    stopEditingQueued: ignore,
    pauseQueue: ignore,
    resumeQueue: ignore,
    stopNonce: 0,
    sendMessage,
  }), [agentName, scopeKey, sendMessage]);

  const messageWindowCtx = useMemo<MessageWindowCtx>(() => ({
    hasOlder: false,
    loadOlder: async () => false,
    entryNavigation: IDLE_NAVIGATION,
    navigationTarget: null,
  }), []);

  const loading = entry?.loading === true;
  const chatHistoryState = useMemo<ChatHistoryState>(() => ({
    loading,
    messageCount: messages.length,
    historyKey: scopeKey,
    seededFromRevisitCache: false,
    sessionNotFound: false,
  }), [loading, messages.length, scopeKey]);

  const telephonyCallsCtx = useMemo<TelephonyCallsContextValue>(
    () => ({ sessionKey: scopeKey, index: indexTelephonyCalls(messages) }),
    [messages, scopeKey],
  );
  const audioPlaybackEvents = useMemo(() => createChatAudioPlaybackEvents(scopeKey), [scopeKey]);

  return (
    <ChatRuntimeContextStack
      runtime={runtime}
      onSendAudio={handleSendAudio}
      onSendAudioChunk={handleSendAudioChunk}
      voiceSendRef={voiceSendRef}
      uploadProgress={uploadProgress}
      chatComposerCtx={chatComposerCtx}
      messageWindowCtx={messageWindowCtx}
      chatHistoryState={chatHistoryState}
      isCompacting={false}
      presenceSurface={presenceSurface}
      remoteAgent={false}
      remoteReplyWaitingFor={null}
      replyStuck={false}
      isRunning={isRunning}
      hostedChatView={null}
      speakerContacts={NO_SPEAKERS}
      readOnly={false}
      audioAutoplayTargets={NO_AUTOPLAY}
      audioPlaybackEvents={audioPlaybackEvents}
      telephonyCallsCtx={telephonyCallsCtx}
    >
      {entry?.onDraft ? <DraftWatch onDraft={entry.onDraft} /> : null}
      <ReplyWaitingLabelContext.Provider value={working === "waiting" ? WAITING_ITS_TURN : null}>
        {children}
      </ReplyWaitingLabelContext.Provider>
    </ChatRuntimeContextStack>
  );
}
