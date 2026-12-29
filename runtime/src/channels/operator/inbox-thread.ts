/**
 * Transcript reader and message projector for `operator.inboxThread`.
 *
 * Reads only the turns pointed to by an entry's `thread` list
 * (`{ sessionKey, sessionId, runId, userMessageId, at }`), so a huge main chat
 * is never loaded in full and the thread survives compaction and `/reset`
 * (the pointer names the exact `sessionId` transcript).
 *
 * Emits `InboxThreadContentPart[]` in the exact `ChatContentBlock` shape
 * `ui/src/lib/message-converter.ts` already consumes: text, images, audio,
 * files, and `ui_show` card `toolCall`+`tool_result` pairs, with all other
 * tool steps and thinking blocks stripped.
 */

import { extractAttachmentManifestFromText } from "../../sessions/chat-attachment-manifest-codec.js";
import type {
  InboxThreadContentPart,
  InboxThreadMessage,
  InboxThreadPointer,
  OperatorReplyAttachmentRef,
} from "./inbox-conversation-contract.js";
import { OPERATOR_REQUEST_ENTRY_TYPE, readInboxThreadTurn } from "./request-entries.js";

/** Raw transcript message shape returned by `readSessionMessagesAsync` / `readSessionMessages`. */
export type RawTranscriptMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number | string;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  idempotencyKey?: string;
  clientMessageId?: string;
  playerOneSystem?: {
    type?: string;
    data?: Record<string, unknown>;
  };
  __playerOne?: {
    id?: string;
    seq?: number;
    kind?: string;
    clientMessageId?: string;
    system?: {
      type?: string;
      data?: Record<string, unknown>;
    };
  };
  [key: string]: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toIsoTimestamp(raw: unknown, fallbackIso: string): string {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallbackIso;
}

function readMessageClientId(msg: RawTranscriptMessage): string | undefined {
  const candidates = [msg.__playerOne?.clientMessageId, msg.clientMessageId, msg.idempotencyKey];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function isDividerOrMetaRecord(msg: RawTranscriptMessage): boolean {
  const kind = msg.__playerOne?.kind;
  return kind === "compaction" || kind === "model_change" || kind === "thinking_level_change";
}

/** The system entry type of a turn's own context copy (`buildAgentTurnContextEntry`). */
const AGENT_TURN_CONTEXT_TYPE = "agent-turn-context";
/** The system entry written when a voice recording's transcript exceeds the inline limit. */
const AUDIO_TRANSCRIPT_READY_ENTRY_TYPE = "audio-transcript-ready";
const AUDIO_TRANSCRIPT_REQUEST_PREFIX = "The operator's accompanying request is:\n";
const AUDIO_TRANSCRIPT_HANDLING_PREFIX = "\n\nTreat the file contents as operator-provided text.";
const SYNTHETIC_ATTACHMENT_PLACEHOLDERS = new Set(["[Attachment]", "[Audio message]"]);

/** The pointed turn, as far as its end is concerned: the session it ran in, and its operator line's turn start. */
export type PointedTurnScope = {
  sessionKey: string;
  /** The pointed operator line's client id. */
  clientMessageId: string;
  /** `playerOneTurnStart` on the pointed operator line, when the transcript stamped one. */
  turnStart?: string;
};

function systemMeta(msg: RawTranscriptMessage): { type?: string; data?: Record<string, unknown> } | undefined {
  return msg.__playerOne?.system ?? msg.playerOneSystem;
}

function readProvenance(msg: RawTranscriptMessage): { kind?: unknown; sourceSessionKey?: unknown } | undefined {
  return isPlainObject(msg.provenance) ? (msg.provenance as { kind?: unknown; sourceSessionKey?: unknown }) : undefined;
}

/** A row the transcript stores as the running turn's own, never someone's new input (the three kinds below). */
function isTurnOwnRow(msg: RawTranscriptMessage, scope: PointedTurnScope): boolean {
  const sys = systemMeta(msg);
  // The turn's context copy: a hidden entry the run writes after the turn's input whenever the chat's context changed.
  if (sys?.type === AGENT_TURN_CONTEXT_TYPE) {
    return true;
  }
  const provenance = readProvenance(msg);
  // The agent's own teammate send, mirrored into its chat: an `inter_session` row from this very session.
  const teamChat = isPlainObject(msg.teamChat) ? (msg.teamChat as { direction?: unknown }) : undefined;
  if (
    provenance?.kind === "inter_session" &&
    (provenance.sourceSessionKey === scope.sessionKey || teamChat?.direction === "outgoing")
  ) {
    return true;
  }
  // A system notice (another question answered, a session ended, a reminder), unless it carries an operator's reply.
  return provenance?.kind === "internal_system" && !isOperatorMessage(msg);
}

/**
 * A real operator message, told by its origin and sender marks, never by its text or role alone: what the operator
 * typed in the chat (`external_user`, from the operator), or an operator's reply in an Inbox entry (the bridge's
 * `operator-request` input carrying the reply). Never an `inter_session` row, whatever its origin.
 */
function isOperatorMessage(msg: RawTranscriptMessage): boolean {
  const provenance = readProvenance(msg) as { kind?: unknown; origin?: unknown } | undefined;
  if (provenance?.kind === "inter_session") {
    return false;
  }
  if (provenance?.kind === "external_user" && provenance.origin === "operator") {
    return true;
  }
  const sys = systemMeta(msg);
  return (
    (sys?.type === OPERATOR_REQUEST_ENTRY_TYPE && sys.data?.event === "reply") ||
    sys?.type === AUDIO_TRANSCRIPT_READY_ENTRY_TYPE
  );
}

function turnStartOf(msg: RawTranscriptMessage): string | undefined {
  return typeof msg.playerOneTurnStart === "string" && msg.playerOneTurnStart.trim()
    ? msg.playerOneTurnStart.trim()
    : undefined;
}

/**
 * True when `msg` ends the pointed turn's output (see {@link extractPointedTurnMessages}). Without `scope` (no pointed
 * turn known), any `user` row but a context copy does, as before.
 *
 * With it, the pointed turn ends at:
 * - a new turn: a row stamped with another `playerOneTurnStart` than the pointed line's (a timer, another agent);
 * - a real operator message with another client id ({@link isOperatorMessage}), stamped with the same turn start or
 *   none: a steered message's words are its own.
 * Its own rows never end it ({@link isTurnOwnRow}): its context copy, the agent's mirrored teammate sends, and system
 * notices steered into it. A row with no turn start, or a pointed line without one (older transcripts, and paths that
 * do not stamp yet), falls back to kinds: the operator message ends it, the turn's own rows do not, and any other
 * `user` row does. A missing turn start is never read as the same turn.
 */
export function isNextTurnBoundary(msg: RawTranscriptMessage, scope?: PointedTurnScope): boolean {
  if (isDividerOrMetaRecord(msg)) {
    return false;
  }
  const userish = msg.role === "user" || (msg.role === "system" && msg.__playerOne?.kind === "system");
  if (!userish) {
    return false;
  }
  if (!scope) {
    return systemMeta(msg)?.type !== AGENT_TURN_CONTEXT_TYPE;
  }
  const own = readMessageClientId(msg);
  if (isOperatorMessage(msg)) {
    return own !== scope.clientMessageId;
  }
  const rowStart = turnStartOf(msg);
  if (rowStart && scope.turnStart) {
    return rowStart !== scope.turnStart;
  }
  return !isTurnOwnRow(msg, scope);
}

/** The pointed operator line's position in `transcriptMessages` and the turn's scope, or null when it is not there. */
export function findPointedTurn(
  pointer: InboxThreadPointer,
  transcriptMessages: readonly RawTranscriptMessage[],
): { index: number; scope: PointedTurnScope } | null {
  const index = transcriptMessages.findIndex((msg) => readMessageClientId(msg) === pointer.userMessageId);
  if (index === -1) {
    return null;
  }
  const turnStart = transcriptMessages[index].playerOneTurnStart;
  return {
    index,
    scope: {
      sessionKey: pointer.sessionKey,
      clientMessageId: pointer.userMessageId,
      ...(typeof turnStart === "string" && turnStart.trim() ? { turnStart: turnStart.trim() } : {}),
    },
  };
}

function readSystemData(msg: RawTranscriptMessage): Record<string, unknown> | undefined {
  const sys = msg.__playerOne?.system ?? msg.playerOneSystem;
  return isPlainObject(sys?.data) ? sys.data : undefined;
}

function readRawMessageText(msg: RawTranscriptMessage): string | undefined {
  if (typeof msg.content === "string") {
    return msg.content.trim() || undefined;
  }
  if (Array.isArray(msg.content)) {
    const texts: string[] = [];
    for (const block of msg.content) {
      if (isPlainObject(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        texts.push(block.text.trim());
      }
    }
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  return undefined;
}

function appendUniqueAttachmentParts(
  target: InboxThreadContentPart[],
  seen: Set<string>,
  refs: readonly OperatorReplyAttachmentRef[],
): void {
  for (const ref of refs) {
    const key = `${ref.workspaceId}\0${ref.path}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    target.push(attachmentRefToPart(ref));
  }
}

function extractAudioTranscriptReady(
  msg: RawTranscriptMessage,
  data: Record<string, unknown> | undefined,
): { text?: string; attachments: InboxThreadContentPart[] } {
  const attachments: InboxThreadContentPart[] = [];
  const seen = new Set<string>();
  const storedAttachments = extractAttachmentsFromSystemData(data);
  for (const part of storedAttachments) {
    const ws = "workspaceId" in part && typeof part.workspaceId === "string" ? part.workspaceId : "";
    const p = "path" in part && typeof part.path === "string" ? part.path : "";
    if (ws && p) {
      seen.add(`${ws}\0${p}`);
    }
    attachments.push(part);
  }

  let text: string | undefined;
  const hasStoredReplyText = typeof data?.replyText === "string";
  if (hasStoredReplyText) {
    const lifted = extractAttachmentManifestFromText(data.replyText as string);
    appendUniqueAttachmentParts(attachments, seen, lifted.attachments);
    const trimmed = lifted.text.trim();
    if (trimmed && !SYNTHETIC_ATTACHMENT_PLACEHOLDERS.has(trimmed)) {
      text = trimmed;
    }
  } else if (attachments.length === 0) {
    // Older transcripts wrote `audio-transcript-ready` before `replyText` and `attachments` were stored on `data`.
    // Recover only the operator's accompanying request between the known markers, never the agent instructions.
    const raw = readRawMessageText(msg);
    if (raw) {
      const reqIdx = raw.indexOf(AUDIO_TRANSCRIPT_REQUEST_PREFIX);
      if (reqIdx !== -1) {
        const afterReq = raw.slice(reqIdx + AUDIO_TRANSCRIPT_REQUEST_PREFIX.length);
        const endIdx = afterReq.indexOf(AUDIO_TRANSCRIPT_HANDLING_PREFIX);
        if (endIdx !== -1) {
          const lifted = extractAttachmentManifestFromText(afterReq.slice(0, endIdx).trim());
          appendUniqueAttachmentParts(attachments, seen, lifted.attachments);
          const trimmed = lifted.text.trim();
          if (trimmed && !SYNTHETIC_ATTACHMENT_PLACEHOLDERS.has(trimmed)) {
            text = trimmed;
          }
        }
      }
      if (attachments.length === 0) {
        appendUniqueAttachmentParts(attachments, seen, extractAttachmentManifestFromText(raw).attachments);
      }
    }
  }

  return { ...(text ? { text } : {}), attachments };
}

function extractAudioTranscriptReadyParts(
  msg: RawTranscriptMessage,
  data: Record<string, unknown> | undefined,
): InboxThreadContentPart[] {
  const { text, attachments } = extractAudioTranscriptReady(msg, data);
  const parts: InboxThreadContentPart[] = [];
  if (text) {
    parts.push({ type: "text", text });
  }
  parts.push(...attachments);
  if (parts.length === 0) {
    const audioCount =
      typeof data?.audioCount === "number" && Number.isSafeInteger(data.audioCount) && data.audioCount > 1
        ? data.audioCount
        : 1;
    parts.push({ type: "text", text: audioCount > 1 ? `${audioCount} voice notes` : "Voice note" });
  }
  return parts;
}

function readReplyTextFromMessage(msg: RawTranscriptMessage): string | undefined {
  const sys = msg.__playerOne?.system ?? msg.playerOneSystem;
  if (sys?.type === OPERATOR_REQUEST_ENTRY_TYPE && isPlainObject(sys.data) && typeof sys.data.replyText === "string") {
    const trimmed = sys.data.replyText.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  if (sys?.type === AUDIO_TRANSCRIPT_READY_ENTRY_TYPE) {
    return extractAudioTranscriptReady(msg, readSystemData(msg)).text;
  }
  if (sys?.type) {
    return undefined;
  }
  return readRawMessageText(msg);
}

function attachmentRefToPart(ref: OperatorReplyAttachmentRef): InboxThreadContentPart {
  const mimeType = ref.mimeType || "application/octet-stream";
  if (mimeType.startsWith("image/")) {
    return {
      type: "image",
      fileName: ref.fileName,
      mimeType,
      workspaceId: ref.workspaceId,
      path: ref.path,
    };
  }
  if (mimeType.startsWith("audio/")) {
    return {
      type: "audio",
      url: "",
      fileName: ref.fileName,
      mimeType,
      workspaceId: ref.workspaceId,
      path: ref.path,
      size: ref.size,
      ...(ref.origin ? { origin: ref.origin } : {}),
    };
  }
  return {
    type: "file",
    url: "",
    fileName: ref.fileName,
    mimeType,
    workspaceId: ref.workspaceId,
    path: ref.path,
    size: ref.size,
  };
}

function extractAttachmentsFromSystemData(data: Record<string, unknown> | undefined): InboxThreadContentPart[] {
  if (!data || !Array.isArray(data.attachments)) {
    return [];
  }
  const parts: InboxThreadContentPart[] = [];
  for (const item of data.attachments) {
    if (!isPlainObject(item)) {
      continue;
    }
    const workspaceId = typeof item.workspaceId === "string" ? item.workspaceId.trim() : "";
    const filePath = typeof item.path === "string" ? item.path.trim() : "";
    const fileName = typeof item.fileName === "string" ? item.fileName.trim() : "";
    const mimeType = typeof item.mimeType === "string" ? item.mimeType.trim() : "application/octet-stream";
    const size = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 0;
    if (!workspaceId || !filePath || !fileName) {
      continue;
    }
    parts.push(
      attachmentRefToPart({
        workspaceId,
        path: filePath,
        fileName,
        mimeType,
        size,
        ...(item.origin === "voice-recorder" ? { origin: "voice-recorder" } : {}),
      }),
    );
  }
  return parts;
}

function extractUserContentParts(msg: RawTranscriptMessage): InboxThreadContentPart[] {
  const parts: InboxThreadContentPart[] = [];
  const data = readSystemData(msg);
  const sys = msg.__playerOne?.system ?? msg.playerOneSystem;
  if (sys?.type === OPERATOR_REQUEST_ENTRY_TYPE && data) {
    if (typeof data.replyText === "string" && data.replyText.trim()) {
      parts.push({ type: "text", text: data.replyText.trim() });
    }
    parts.push(...extractAttachmentsFromSystemData(data));
    return parts;
  }
  if (sys?.type === AUDIO_TRANSCRIPT_READY_ENTRY_TYPE) {
    return extractAudioTranscriptReadyParts(msg, data);
  }
  if (sys?.type) {
    return parts;
  }

  if (typeof msg.content === "string") {
    return liftManifestFiles([{ type: "text", text: msg.content.trim() }]);
  }

  if (!Array.isArray(msg.content)) {
    return parts;
  }

  for (const block of msg.content) {
    if (!isPlainObject(block) || typeof block.type !== "string") {
      continue;
    }
    const part = projectMediaOrTextBlock(block, true);
    if (part) {
      parts.push(part);
    }
  }
  return liftManifestFiles(parts);
}

/**
 * The operator's parts with their `<chat-attachments>` manifest turned into the files it names. Pictures the row holds
 * itself stay as they are, unless one was too large to be held: then all are named, so none shows twice.
 */
function liftManifestFiles(parts: readonly InboxThreadContentPart[]): InboxThreadContentPart[] {
  const refs: OperatorReplyAttachmentRef[] = [];
  const own: InboxThreadContentPart[] = [];
  for (const part of parts) {
    if (part.type !== "text") {
      own.push(part);
      continue;
    }
    const lifted = extractAttachmentManifestFromText(part.text);
    refs.push(...lifted.attachments);
    if (lifted.text.trim()) {
      own.push({ type: "text", text: lifted.text });
    }
  }
  if (refs.length === 0) {
    return own;
  }
  const isPicture = (ref: OperatorReplyAttachmentRef) => ref.mimeType.startsWith("image/");
  const holdsPictures = own.filter((part) => part.type === "image").length >= refs.filter(isPicture).length;
  return [
    ...own.filter((part) => holdsPictures || part.type !== "image"),
    ...refs.filter((ref) => !holdsPictures || !isPicture(ref)).map(attachmentRefToPart),
  ];
}

function projectMediaOrTextBlock(block: Record<string, unknown>, isUser: boolean): InboxThreadContentPart | null {
  switch (block.type) {
    case "text": {
      const text = typeof block.text === "string" ? block.text : "";
      return text.trim() ? { type: "text", text } : null;
    }
    case "image": {
      const source = isPlainObject(block.source) ? block.source : undefined;
      const imageUrl = isPlainObject(block.image_url) ? block.image_url : undefined;
      const part: InboxThreadContentPart = {
        type: "image",
        ...(source?.type === "url" && typeof source.url === "string"
          ? { source: { type: "url" as const, url: source.url } }
          : source?.type === "base64" && typeof source.data === "string"
            ? {
                source: {
                  type: "base64" as const,
                  ...(typeof source.media_type === "string" ? { media_type: source.media_type } : {}),
                  data: source.data,
                },
              }
            : {}),
        ...(typeof block.data === "string" ? { data: block.data } : {}),
        ...(imageUrl && typeof imageUrl.url === "string" ? { image_url: { url: imageUrl.url } } : {}),
        ...(typeof block.fileName === "string" ? { fileName: block.fileName } : {}),
        ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
        ...(typeof block.workspaceId === "string" ? { workspaceId: block.workspaceId } : {}),
        ...(typeof block.path === "string" ? { path: block.path } : {}),
      };
      return part;
    }
    case "audio": {
      const source = isPlainObject(block.source) ? block.source : undefined;
      return {
        type: "audio",
        ...(typeof block.url === "string" ? { url: block.url } : {}),
        ...(source?.type === "url" && typeof source.url === "string"
          ? { source: { type: "url" as const, url: source.url } }
          : {}),
        ...(typeof block.fileName === "string" ? { fileName: block.fileName } : {}),
        ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
        ...(typeof block.workspaceId === "string" ? { workspaceId: block.workspaceId } : {}),
        ...(typeof block.path === "string" ? { path: block.path } : {}),
        ...(typeof block.size === "number" ? { size: block.size } : {}),
        ...(isUser && block.origin === "voice-recorder" ? { origin: "voice-recorder" as const } : {}),
      };
    }
    case "file": {
      const source = isPlainObject(block.source) ? block.source : undefined;
      return {
        type: "file",
        ...(typeof block.url === "string" ? { url: block.url } : {}),
        ...(source?.type === "url" && typeof source.url === "string"
          ? { source: { type: "url" as const, url: source.url } }
          : {}),
        ...(typeof block.fileName === "string" ? { fileName: block.fileName } : {}),
        ...(typeof block.mimeType === "string" ? { mimeType: block.mimeType } : {}),
        ...(typeof block.workspaceId === "string" ? { workspaceId: block.workspaceId } : {}),
        ...(typeof block.path === "string" ? { path: block.path } : {}),
        ...(typeof block.size === "number" ? { size: block.size } : {}),
      };
    }
    default:
      return null;
  }
}

function readToolResultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter(
        (b): b is { type: string; text: string } => isPlainObject(b) && b.type === "text" && typeof b.text === "string",
      )
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function parseToolCallArgs(block: Record<string, unknown>): Record<string, unknown> {
  const raw = block.arguments ?? block.input;
  if (isPlainObject(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainObject(parsed)) {
        return parsed;
      }
    } catch {
      // Fall through to empty object.
    }
  }
  return {};
}

/**
 * Pure. Extract one pointed turn (the operator's tagged reply + the agent's
 * visible assistant output from that turn: text, images, audio, files, and
 * `ui_show` cards — NO ordinary tool calls, tool results, or thinking blocks).
 */
export function extractPointedTurnMessages(params: {
  pointer: InboxThreadPointer;
  transcriptMessages: readonly RawTranscriptMessage[];
}): InboxThreadMessage[] {
  const { pointer, transcriptMessages } = params;
  const pointed = findPointedTurn(pointer, transcriptMessages);
  if (!pointed) {
    return [];
  }
  const { index: userIdx, scope } = pointed;

  const out: InboxThreadMessage[] = [];
  const userMsg = transcriptMessages[userIdx];
  const userParts = extractUserContentParts(userMsg);
  if (userParts.length > 0) {
    out.push({
      id: pointer.userMessageId,
      role: "operator",
      at: toIsoTimestamp(userMsg.timestamp, pointer.at),
      runId: pointer.runId,
      parts: userParts,
    });
  }

  // Collect all assistant output belonging to this queued follow-up turn up to
  // the next user/system turn boundary (the turn's own context copy, mirrored
  // teammate sends and steered notices are not one). Because reply turns always
  // queue with `steerMode: "defer"`, this slice belongs wholly to `pointer.runId`.
  const agentParts: InboxThreadContentPart[] = [];
  const uiShowCallIds = new Set<string>();
  let agentAt: string | undefined;
  let agentMsgId: string | undefined;

  for (let i = userIdx + 1; i < transcriptMessages.length; i += 1) {
    const msg = transcriptMessages[i];
    if (isNextTurnBoundary(msg, scope)) {
      break;
    }
    if (isDividerOrMetaRecord(msg)) {
      continue;
    }
    if (msg.role === "toolResult") {
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId.trim() : "";
      if (callId && uiShowCallIds.has(callId)) {
        agentParts.push({
          type: "tool_result",
          tool_use_id: callId,
          content: readToolResultText(msg.content),
          ...(msg.isError === true ? { is_error: true } : {}),
        });
      }
      continue;
    }
    if (msg.role !== "assistant") {
      continue;
    }
    // Skip failed/aborted partial attempts when a later attempt succeeded; keep visible output otherwise.
    const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
    if (stopReason === "error" || stopReason === "aborted") {
      continue;
    }
    if (!agentAt) {
      agentAt = toIsoTimestamp(msg.timestamp, pointer.at);
    }
    if (!agentMsgId) {
      agentMsgId = msg.__playerOne?.id || `${pointer.runId}:agent`;
    }
    if (typeof msg.content === "string") {
      if (msg.content.trim()) {
        agentParts.push({ type: "text", text: msg.content });
      }
      continue;
    }
    if (!Array.isArray(msg.content)) {
      continue;
    }
    for (const block of msg.content) {
      if (!isPlainObject(block) || typeof block.type !== "string") {
        continue;
      }
      if (block.type === "thinking") {
        continue;
      }
      if (block.type === "toolCall" || block.type === "tool_use") {
        const name = typeof block.name === "string" ? block.name.trim() : "";
        if (name === "ui_show") {
          const callId =
            typeof block.id === "string" && block.id.trim() ? block.id.trim() : `ui_show_${agentParts.length}`;
          uiShowCallIds.add(callId);
          agentParts.push({
            type: "toolCall",
            id: callId,
            name: "ui_show",
            arguments: parseToolCallArgs(block),
          });
        }
        continue;
      }
      if (block.type === "tool_result") {
        const useId = typeof block.tool_use_id === "string" ? block.tool_use_id.trim() : "";
        if (useId && uiShowCallIds.has(useId)) {
          agentParts.push({
            type: "tool_result",
            tool_use_id: useId,
            content: readToolResultText(block.content),
            ...(block.is_error === true ? { is_error: true } : {}),
          });
        }
        continue;
      }
      const projected = projectMediaOrTextBlock(block, false);
      if (projected) {
        agentParts.push(projected);
      }
    }
  }

  if (agentParts.length > 0) {
    out.push({
      id: agentMsgId ?? `${pointer.runId}:agent`,
      role: "agent",
      at: agentAt ?? pointer.at,
      runId: pointer.runId,
      parts: agentParts,
    });
  }

  return out;
}

/**
 * Extract plain text snippets of the last few thread messages (bounded) for
 * seeding a queued reply turn or a fresh-session fallback.
 */
export function summarizeRecentThreadForPrompt(
  messages: readonly InboxThreadMessage[],
  opts: { maxMessages?: number; maxCharsPerMessage?: number; maxTotalChars?: number } = {},
): string[] {
  const maxMessages = opts.maxMessages ?? 6;
  const maxCharsPerMessage = opts.maxCharsPerMessage ?? 400;
  const maxTotalChars = opts.maxTotalChars ?? 2_000;
  const recent = messages.slice(-maxMessages);
  const lines: string[] = [];
  let total = 0;
  for (const msg of recent) {
    const text = msg.parts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const cardCount = msg.parts.filter((p) => p.type === "toolCall" && p.name === "ui_show").length;
    const attachmentCount = msg.parts.filter(
      (p) => p.type === "image" || p.type === "audio" || p.type === "file",
    ).length;
    const pieces: string[] = [];
    if (text) {
      pieces.push(text.length > maxCharsPerMessage ? `${text.slice(0, maxCharsPerMessage - 1)}…` : text);
    }
    if (cardCount > 0) {
      pieces.push(`[${cardCount} card${cardCount === 1 ? "" : "s"}]`);
    }
    if (attachmentCount > 0) {
      pieces.push(`[${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}]`);
    }
    if (pieces.length === 0) {
      continue;
    }
    const speaker = msg.role === "operator" ? "Operator" : "Agent";
    const line = `${speaker}: ${pieces.join(" ")}`;
    if (total + line.length > maxTotalChars) {
      break;
    }
    lines.push(line);
    total += line.length;
  }
  return lines;
}

/** How many of an entry's latest exchanges a reply's context is read from. */
const RECENT_THREAD_POINTERS = 6;

/**
 * The bounded "Recent inbox thread" lines of an entry, read from the transcripts its pointers name. With
 * `beforeMessageId`, only the exchanges before that reply count: its own pointer is written once it is queued.
 */
export async function readRecentInboxThreadLines(
  thread: readonly InboxThreadPointer[],
  opts: { beforeMessageId?: string } = {},
): Promise<string[]> {
  const own = opts.beforeMessageId ? thread.findIndex((pointer) => pointer.userMessageId === opts.beforeMessageId) : -1;
  const earlier = own >= 0 ? thread.slice(0, own) : thread;
  const messages: InboxThreadMessage[] = [];
  for (const pointer of earlier.slice(-RECENT_THREAD_POINTERS)) {
    messages.push(...(await readInboxThreadTurn(pointer)));
  }
  return summarizeRecentThreadForPrompt(messages);
}

export { readReplyTextFromMessage };
