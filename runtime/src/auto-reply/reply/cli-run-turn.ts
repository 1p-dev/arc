/**
 * The turn a chat's reply answers, as a command-line run is given it (`agents/cli-owner-turn.ts`): the fields the
 * embedded run reads its own turn from, and whether the turn holds its sender's words alone.
 */
import type { CliRunTurn } from "../../agents/cli-owner-turn.js";
import type { TemplateContext } from "../templating.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import type { FollowupRun } from "./queue.js";

/**
 * Channels whose group messages are checked to keep every other person's content (earlier messages, a quoted or
 * forwarded message and its files, a thread) in fields of their own, never in the sender's words. Any other channel's
 * group message is never the owner's words alone. Add a channel only after checking its inbound code.
 */
const CHECKED_CHANNELS: ReadonlySet<string> = new Set(["telegram"]);

/**
 * The fields a checked channel's message, and the runtime around it, may set while holding nothing but the sender's
 * own words and the facts of its delivery. Any other field set to a value means the turn may hold someone else's.
 */
const SENDERS_OWN_FIELDS: ReadonlySet<string> = new Set([
  "AccountId",
  "Body",
  "BodyForAgent",
  "BodyForCommands",
  "BodyStripped",
  "BotUsername",
  "ChatType",
  "CommandAuthorized",
  "CommandBody",
  "ConversationLabel",
  "From",
  "GroupSubject",
  "GroupSystemPrompt",
  "IsForum",
  "IsNewSession",
  "MediaPath",
  "MediaPaths",
  "MediaType",
  "MediaTypes",
  "MediaUrl",
  "MediaUrls",
  "MessageSid",
  "MessageThreadId",
  "OriginatingChannel",
  "OriginatingTo",
  "PlainBody",
  "PressedMessageId",
  "Provider",
  "RawBody",
  "SenderId",
  "SenderName",
  "SenderUsername",
  "SessionId",
  "SessionKey",
  "Sticker",
  "StickerMediaIncluded",
  "Surface",
  "Timestamp",
  "To",
  "Transcript",
  "WasMentioned",
]);

function isSet(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return !Array.isArray(value) || value.length > 0;
}

/**
 * Whether everything in the turn is known to be its sender's own: a message from a checked channel that sets no field
 * but those known to hold only the sender's words and its delivery. Earlier messages, a quoted or forwarded message,
 * forwarded files, a thread it continues, added context, or any field this code does not know: no.
 */
export function turnHoldsOnlySendersWords(ctx: TemplateContext): boolean {
  const channel = (ctx.OriginatingChannel ?? ctx.Surface ?? ctx.Provider ?? "").toString().trim().toLowerCase();
  if (!CHECKED_CHANNELS.has(channel)) {
    return false;
  }
  return Object.entries(ctx).every(([field, value]) => !isSet(value) || SENDERS_OWN_FIELDS.has(field));
}

/** Whether the message came from a group or channel chat. */
export function replyIsInSharedChat(ctx: TemplateContext): boolean {
  return ctx.ChatType === "group" || ctx.ChatType === "channel";
}

export function cliRunTurnOfReply(params: {
  run: FollowupRun["run"];
  sessionCtx: TemplateContext;
  isSentry: boolean;
}): CliRunTurn {
  return {
    run: {
      inputProvenance: params.run.inputProvenance,
      senderIsOwner: params.run.senderIsOwner,
      ownerAuthoritySource: params.run.ownerAuthoritySource,
      messageProvider: resolveOriginMessageProvider({
        originatingChannel: params.sessionCtx.OriginatingChannel,
        provider: params.sessionCtx.Provider,
      }),
      trigger: params.isSentry ? "heartbeat" : "user",
    },
    ownersWordsOnly: turnHoldsOnlySendersWords(params.sessionCtx),
    sharedChat: replyIsInSharedChat(params.sessionCtx),
  };
}
