import type { StickerMetadata } from "../../extensions/telegram/api.js";
import type { ChannelId } from "../channels/plugins/types.js";
import type { MediaUnderstandingDecision, MediaUnderstandingOutput } from "../media-understanding/types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { UiResponseStamp } from "../ui-cards/stamp.js";
import type { InternalMessageChannel } from "../utils/message-channel.js";
import type { CommandArgs } from "./commands-registry.types.js";

/** Valid message channels for routing. */
export type OriginatingChannelType = ChannelId | InternalMessageChannel;

/** A file a channel could not bring in from an inbound message, and why. */
export type InboundMediaNotReceived = {
  /** The file's name as the sender's app gave it, when it gave one. */
  fileName?: string;
  /** `too-large`: over the channel's limit; `unavailable`: the download failed. */
  reason: "too-large" | "unavailable";
  /** The limit the file was over, for `too-large`. */
  limitBytes?: number;
};

export type MsgContext = {
  Body?: string;
  /**
   * Agent prompt body (may include envelope/history/context). Prefer this for prompt shaping.
   * Should use real newlines (`\n`), not escaped `\\n`.
   */
  BodyForAgent?: string;
  /**
   * Recent chat history for context (untrusted user content). Prefer passing this
   * as structured context blocks in the user prompt rather than rendering plaintext envelopes.
   */
  InboundHistory?: Array<{
    sender: string;
    body: string;
    timestamp?: number;
  }>;
  /**
   * Raw message body without structural context (history, sender labels).
   * Legacy alias for CommandBody. Falls back to Body if not set.
   */
  RawBody?: string;
  /**
   * Plain sender-written message text without channel-prepended envelope
   * headers or quoted reply history, when `Body`/`CommandBody` carries those
   * for agents or flow triggers (e.g. email's `Subject:`/`From:`/`Auth:` block).
   */
  PlainBody?: string;
  /**
   * Prefer for command detection; RawBody is treated as legacy alias.
   */
  CommandBody?: string;
  /**
   * Command parsing body. Prefer this over CommandBody/RawBody when set.
   * Should be the "clean" text (no history/sender context).
   */
  BodyForCommands?: string;
  CommandArgs?: CommandArgs;
  From?: string;
  To?: string;
  SessionKey?: string;
  /** Provider account id (multi-account). */
  AccountId?: string;
  ParentSessionKey?: string;
  MessageSid?: string;
  /** Browser-generated per-message delivery identity. Never place it in Body. */
  ClientMessageId?: string;
  /** A card press (private-repo/1p/plans/ui-cards/): recorded on the user entry, never in Body. */
  UiResponse?: UiResponseStamp;
  /** Provider-specific full message id when MessageSid is a shortened alias. */
  MessageSidFull?: string;
  MessageSids?: string[];
  MessageSidFirst?: string;
  MessageSidLast?: string;
  /**
   * Set only when this inbound is a press on a message's controls (a button,
   * a menu choice, a form opened from it) rather than something the sender
   * wrote: the id of that message. The body is then the control's value, which
   * is never an answer typed by a person.
   */
  PressedMessageId?: string;
  ReplyToId?: string;
  /**
   * Ordered candidate parent/thread message ids for native reply correlation
   * when a channel carries a thread chain (e.g. email `In-Reply-To` followed
   * by `References`, newest first).
   */
  ReplyToIds?: string[];
  /**
   * When true, inbound answer matching must require a native reply correlation
   * against a delivered message id rather than falling back to sole-pending
   * sender matching (for example, email where bare `From` can be forged when
   * DMARC is absent).
   */
  RequireNativeReplyForAnswer?: boolean;
  /**
   * Root message id for thread reconstruction (used by Feishu for root_id).
   * When a message is part of a thread, this is the id of the first message.
   */
  RootMessageId?: string;
  /** Provider-specific full reply-to id when ReplyToId is a shortened alias. */
  ReplyToIdFull?: string;
  ReplyToBody?: string;
  ReplyToSender?: string;
  ReplyToIsQuote?: boolean;
  /** Forward origin from the reply target (when reply_to_message is a forwarded message). */
  ReplyToForwardedFrom?: string;
  ReplyToForwardedFromType?: string;
  ReplyToForwardedFromId?: string;
  ReplyToForwardedFromUsername?: string;
  ReplyToForwardedFromTitle?: string;
  ReplyToForwardedDate?: number;
  ForwardedFrom?: string;
  ForwardedFromType?: string;
  ForwardedFromId?: string;
  ForwardedFromUsername?: string;
  ForwardedFromTitle?: string;
  ForwardedFromSignature?: string;
  ForwardedFromChatType?: string;
  ForwardedFromMessageId?: number;
  ForwardedDate?: number;
  ThreadStarterBody?: string;
  /** Full thread history when starting a new thread session. */
  ThreadHistoryBody?: string;
  IsFirstThreadTurn?: boolean;
  ThreadLabel?: string;
  MediaPath?: string;
  MediaUrl?: string;
  MediaType?: string;
  MediaDir?: string;
  MediaPaths?: string[];
  /** Door-verified attachment paths for web uploads (never parsed from untrusted text). */
  InboundAttachmentPaths?: string[];
  MediaUrls?: string[];
  MediaTypes?: string[];
  /** Telegram sticker metadata (emoji, set name, file IDs, cached description). */
  Sticker?: StickerMetadata;
  /** True when current-turn sticker media is present in MediaPaths (false for cached-description path). */
  StickerMediaIncluded?: boolean;
  OutputDir?: string;
  OutputBase?: string;
  /** Remote host for SCP when media lives on a different machine (e.g., player-one@192.168.64.3). */
  MediaRemoteHost?: string;
  Transcript?: string;
  MediaUnderstanding?: MediaUnderstandingOutput[];
  MediaUnderstandingDecisions?: MediaUnderstandingDecision[];
  /**
   * Model-only text the media understanding pass produced about this message's
   * files on an inbound reply turn: image and video descriptions, and the text
   * extracted from a document. It travels in the message's `inbound-media`
   * entry (`media-note.ts`), never in the sender's words.
   */
  InboundMediaContext?: string;
  /**
   * Files on this message the channel could not bring in: too large for its
   * limit, or the download failed. The model is told in the message's
   * `inbound-media` entry (`media-note.ts`); the files are not in `MediaPaths`
   * and the channel's placeholder is not the sender's words.
   */
  MediaNotReceived?: InboundMediaNotReceived[];
  /**
   * The attachment indexes (`MediaPaths` order) transcribed as voice notes by
   * the web chat's voice-note step (`inbound-voice-notes.ts`). Their transcript
   * is the sender's words, so the inbound media note leaves them out, as no
   * note accompanies a web voice note.
   */
  TranscribedVoiceNoteIndexes?: number[];
  LinkUnderstanding?: string[];
  Prompt?: string;
  MaxChars?: number;
  ChatType?: string;
  /** Human label for envelope headers (conversation label, not sender). */
  ConversationLabel?: string;
  GroupSubject?: string;
  /** Human label for channel-like group conversations (e.g. #general, #support). */
  GroupChannel?: string;
  GroupSpace?: string;
  GroupMembers?: string;
  GroupSystemPrompt?: string;
  /**
   * The sending page's own context for this one message (`chat.send` `extraSystemPrompt`). Model-only: it rides the
   * message's hidden request context, so it reaches the model whether the message runs as its own turn or is steered
   * into a running one.
   */
  RequestSystemPrompt?: string;
  /** Untrusted metadata that must not be treated as system instructions. */
  UntrustedContext?: string[];
  /** System-attached provenance for the current inbound message. */
  InputProvenance?: InputProvenance;
  /** A channel's own allowlist for this message (Discord users). Not owner authority: only `commands.ownerAllowFrom` names the operator (`auto-reply/owner-allow-from.ts`). */
  OwnerAllowFrom?: Array<string | number>;
  SenderName?: string;
  SenderId?: string;
  SenderUsername?: string;
  SenderTag?: string;
  SenderE164?: string;
  Timestamp?: number;
  /** Provider label (e.g. whatsapp, telegram). */
  Provider?: string;
  /** Provider surface label (e.g. discord, slack). Prefer this over `Provider` when available. */
  Surface?: string;
  /** Platform bot username when command mentions should be normalized. */
  BotUsername?: string;
  WasMentioned?: boolean;
  CommandAuthorized?: boolean;
  CommandSource?: "text" | "native";
  CommandTargetSessionKey?: string;
  /** Runtime client scopes when the message originates from the runtime. */
  GatewayClientScopes?: string[];
  /** Runtime client device id when the message originates from an operator connection. */
  GatewayClientDeviceId?: string;
  /** The message came over an Arc app's connection, which can't say yes to what needs the operator's own. */
  GatewayClientIsApp?: boolean;
  /** Server-stamped when an internal chat message came over a direct owner-operator connection (`isDirectOwnerOperatorCaller`). */
  GatewayClientIsDirectOwnerOperator?: boolean;
  /**
   * The session this turn runs in carries the sticky owner-authority stamp
   * (`SessionEntry.ownerAuthority`). Read only by the one owner-authority
   * resolver (`agents/session-owner-authority.ts`); never populate it from an
   * inbound message or client payload.
   */
  SessionOwnerAuthority?: boolean;
  /**
   * Server-side flag stamped strictly when this exact turn was started by a
   * verified user message from the instance's primary operator (never a
   * co-admin, non-owner, cron/system wake, email, or telephony caller).
   */
  PrimaryOperatorTurn?: boolean;
  /**
   * The ingress DECLARES that this turn carries an external user's message
   * rather than the session owner's, which suppresses the stamp above. A
   * default classification of the transport is not that declaration.
   */
  SenderIsExternalUser?: boolean;
  /**
   * The message came from an Arc app's own connection that does not act as the owner. Server-side, set only by
   * `chat.send` from the connection's mark, through `appSenderFields` (`apps/permissions/`). An app's message is never
   * the owner's, whatever `commands.ownerAllowFrom` says, and never a command.
   */
  SenderIsApp?: boolean;
  /**
   * The message came from an external software caller authenticated via the platform-caller seam
   * (`client.internal.platformCaller`, D-1126). Server-side, set only by `chat.send` through
   * `platformCallerSenderFields`. Never the owner, never a command, and never steers into a running turn.
   */
  SenderIsSoftware?: boolean;
  /**
   * The ingress could not verify that the sender is who the message claims:
   * an email whose From failed its account's sender-trust check (DMARC, read
   * from the receiving server's own Authentication-Results). For this message
   * the sender's identity confers no owner authority, and the session's
   * inherited owner stamp does not apply. Set only by a channel ingress.
   */
  SenderIdentityUnverified?: boolean;
  /**
   * Internal-only authority delegated by a trusted run producer.
   * Never populate this from an inbound message or client payload.
   */
  TrustedRunAuthority?: "owner";
  /**
   * Internal-only system-event drain constraint set by trusted runners (such as
   * plain inside heartbeats) so only runtime session-settings notices may drain
   * into the turn. Never populate this from an inbound message or client payload.
   */
  SystemEventDrainFilter?: "session-settings-only";
  /** Thread identifier (Telegram topic id or Matrix thread event id). */
  MessageThreadId?: string | number;
  /** Platform-native channel/conversation id (e.g. Slack DM channel "D…" id). */
  NativeChannelId?: string;
  /** Telegram forum supergroup marker. */
  IsForum?: boolean;
  /** Warning: DM has topics enabled but this message is not in a topic. */
  TopicRequiredButMissing?: boolean;
  /**
   * Originating channel for reply routing.
   * When set, replies should be routed back to this provider
   * instead of using lastChannel from the session.
   */
  OriginatingChannel?: OriginatingChannelType;
  /**
   * Originating destination for reply routing.
   * The chat/channel/user ID where the reply should be sent.
   */
  OriginatingTo?: string;
  /**
   * True when the current turn intentionally requested external delivery to
   * OriginatingChannel/OriginatingTo, rather than inheriting stale session route metadata.
   */
  ExplicitDeliverRoute?: boolean;
  /**
   * Provider-specific parent conversation id for threaded contexts.
   * For Discord threads, this is the parent channel id.
   */
  ThreadParentId?: string;
  /**
   * Messages from hooks to be included in the response.
   * Used for hook confirmation messages like "Session context saved to memory".
   */
  HookMessages?: string[];
};

export type FinalizedMsgContext = Omit<MsgContext, "CommandAuthorized"> & {
  /**
   * Always set by finalizeInboundContext().
   * Default-deny: missing/undefined becomes false.
   */
  CommandAuthorized: boolean;
};

export type TemplateContext = MsgContext & {
  BodyStripped?: string;
  SessionId?: string;
  IsNewSession?: string;
};

function formatTemplateValue(value: unknown): string {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "symbol" || typeof value === "function") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value
      .flatMap((entry) => {
        if (entry == null) {
          return [];
        }
        if (typeof entry === "string") {
          return [entry];
        }
        if (typeof entry === "number" || typeof entry === "boolean" || typeof entry === "bigint") {
          return [String(entry)];
        }
        return [];
      })
      .join(",");
  }
  if (typeof value === "object") {
    return "";
  }
  return "";
}

// Simple {{Placeholder}} interpolation using inbound message context.
export function applyTemplate(str: string | undefined, ctx: TemplateContext) {
  if (!str) {
    return "";
  }
  return str.replace(/{{\s*(\w+)\s*}}/g, (_, key) => {
    const value = ctx[key as keyof TemplateContext];
    return formatTemplateValue(value);
  });
}
