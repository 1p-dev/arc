/**
 * The unified Inbox's wire types, as the UI reads and sends them: a copy of the runtime's
 * `runtime/src/channels/operator/inbox-conversation-contract.ts`, from its first type to its end.
 *
 * A copy and not an import, as `apps-ui/EntryThread.tsx` keeps its own: the UI image builds `ui/` without the
 * runtime's sources (`Dockerfile.ui`; `platform-tests/unit/imports-resolve-inside-the-image.test.ts`). The two must
 * stay the same: `inbox-conversation-wire.test.ts` compares them, so a change to the runtime's contract fails until
 * this copy follows it.
 */

/** Entry body written as a chat message: markdown plus `ui_show` card ids. */
export type InboxEntryChatBody = {
  /** Opening message markdown (images, workspace links, embeds as in main chat). */
  markdown?: string;
  /** `ui_show` card ids belonging to this entry's opening message. */
  uiIds?: string[];
};

/** Back-reference linking a lifted entry option to a body card's choice action. */
export type InboxOptionFromCard = {
  uiId: string;
  action: string;
  /** Card revision at the time this choice was lifted (used for stale-card guard on press). */
  cardRevision?: number;
};

/** Arc tone vocabulary allowed on choice buttons (`TONES` in `a2ui-chat-catalogue.mjs`). */
export type InboxOptionColour = "neutral" | "brand" | "success" | "warning" | "danger" | "info";

/** Structured option shape with optional effect line, icon, colour, and card origin. */
export type InboxEntryOption = {
  label: string;
  effect?: string;
  icon?: string;
  colour?: InboxOptionColour;
  fromCard?: InboxOptionFromCard;
};

export type InboxConversationState = "answering" | "replied" | "no_reply_yet";

/** Pointer stored on an entry linking one reply turn to its transcript turn. */
export type InboxThreadPointer = {
  sessionKey: string;
  sessionId: string;
  runId: string;
  userMessageId: string;
  at: string;
};

/**
 * Runtime content block subset consumed directly by `ui/src/lib/message-converter.ts`
 * (`ChatContentBlock[]`), keeping text, images, audio, files, and `ui_show` card
 * pairs while omitting ordinary tool steps and reasoning blocks.
 */
export type InboxThreadTextPart = {
  type: "text";
  text: string;
};

export type InboxThreadImagePart = {
  type: "image";
  source?: { type: "url"; url: string } | { type: "base64"; media_type?: string; data: string };
  data?: string;
  image_url?: { url: string };
  fileName?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
};

export type InboxThreadAudioPart = {
  type: "audio";
  url?: string;
  source?: { type: "url"; url: string };
  fileName?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
  origin?: "voice-recorder";
};

export type InboxThreadFilePart = {
  type: "file";
  url?: string;
  source?: { type: "url"; url: string };
  fileName?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
};

export type InboxThreadCardToolCallPart = {
  type: "toolCall";
  id: string;
  name: "ui_show";
  arguments: Record<string, unknown>;
};

export type InboxThreadCardToolResultPart = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

export type InboxThreadContentPart =
  | InboxThreadTextPart
  | InboxThreadImagePart
  | InboxThreadAudioPart
  | InboxThreadFilePart
  | InboxThreadCardToolCallPart
  | InboxThreadCardToolResultPart;

export type InboxThreadMessage = {
  id: string;
  role: "operator" | "agent";
  at: string;
  runId?: string;
  parts: InboxThreadContentPart[];
};

export type InboxThreadReplyTarget = {
  agentId: string;
  agentName: string;
  live: boolean;
};

export type OperatorInboxThreadParams = {
  id: string;
  projectId?: string;
};

export type OperatorInboxThreadResult = {
  id: string;
  revision: number;
  unread: boolean;
  body: InboxEntryChatBody | null;
  messages: InboxThreadMessage[];
  conversationState?: InboxConversationState;
  replyTarget?: InboxThreadReplyTarget;
  /** Decorated inbox row (same shape as `operator.inboxList` / `inboxListAll`), for deep links (`?entry=<id>`). */
  request?: Record<string, unknown>;
  /** Resolved `ui_show` card records keyed by `uiId`, with media signed for the calling device. */
  cardsById?: Record<string, Record<string, unknown>>;
};

export type OperatorReplyAttachmentRef = {
  workspaceId: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  origin?: "voice-recorder";
};

export type OperatorReplyToRequestParams = {
  requestId: string;
  message?: string;
  attachments?: OperatorReplyAttachmentRef[];
  idempotencyKey?: string;
  via?: string;
  from?: {
    senderId?: string;
    displayName?: string;
    conversationId?: string;
  };
};

export type OperatorReplyToRequestResult = {
  ok: true;
  requestId: string;
  runId: string;
  userMessageId: string;
  sessionKey: string;
  replyTurnAt: string;
  request: Record<string, unknown>;
};

export type WorkspaceFilesSignUrlParams = {
  workspaceId: string;
  path: string;
  projectId?: string;
};

/** Cross-project signing params for All-projects inbox entries: entry's project is resolved server-side from `requestId`. */
export type WorkspaceFilesSignUrlAllParams = {
  requestId: string;
  workspaceId: string;
  path: string;
};

export type WorkspaceFilesSignUrlResult = {
  url: string;
};
