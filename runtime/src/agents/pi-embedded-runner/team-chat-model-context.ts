import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { isA2aPeerSendRecord } from "../../a2a/conversation/peer-send.js";
import {
  type InputProvenance,
  isHostedOwnerInputProvenance,
  localSourceModelMarker,
  readRemotePeerAuthor,
} from "../../sessions/input-provenance.js";
import {
  buildRemoteAuthorModelMarker,
  OWNER_PRIVATE_AUTHOR_MODEL_MARKER,
  type RemoteSpeakerContact,
  type TeamChatRemoteAuthor,
  UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
} from "../../sessions/remote-author.js";
import {
  buildTeamChatModelMarker,
  buildTeamChatOutgoingModelMarker,
  normalizeTeamChatRecord,
  type TeamChatRecord,
} from "../../sessions/team-chat.js";
import { isOutsideAuthor, neutralizeOutsideText } from "../outside-text.js";
import { mergeConsecutiveUserMessages } from "../pi-embedded-helpers/turns.js";
import { awaitsSenderLabel, markSenderLabeled } from "../sender-record.js";
import { finalizeSystemMessagesForModel, isSystemEntryTextBlock } from "../system-message-context.js";

/**
 * Attribution for incoming teammate turns, applied to the provider copy only.
 *
 * The team-chat attribution contract (`docs/technical/subsystems/teams.md`):
 * the persisted text stays clean for the UI, and a provider-boundary copy is
 * prefixed with `[Team chat: message from agent "...", not the operator]` on
 * EVERY incoming teammate turn. Only incoming user-role teammate messages are
 * annotated; assistant history never is.
 *
 * "Every incoming teammate turn" is the half this used to miss. Marking only
 * the newest user message from the CURRENT run's record attributed a teammate
 * message on the request that delivered it and left it bare on every request
 * after -- the next provider call inside the same run included. An agent
 * reading its own context therefore saw the message that opened its session as
 * a plain, unattributed user turn, indistinguishable from operator speech
 * (shakedown 0.3.188, finding F8).
 *
 * Attribution comes from each message's OWN `teamChat` record and from nothing
 * else. That reads identically live and replayed, keeps the cached provider
 * prefix byte-stable, and -- the part the 0.3.193 shakedown bought (N5) -- is
 * the only thing at this boundary that can tell a teammate's words from the
 * runtime's own. `convertToLlm` rebuilds every `role: "custom"` record as a
 * bare `{ role: "user", content, timestamp }`, so `player-one.reply_time_context`
 * and `player-one.inbound_context` reach the model looking exactly like speech;
 * what they never carry is a record. The run's own input carries one before pi
 * sees it (`run/team-chat-run-input.ts`), so no message here needs guessing at,
 * and a record is required rather than inferred: no fallback, no "newest user
 * message", no reading of the text to decide whose it is.
 *
 * The other half of "every incoming teammate turn" is WHEN this runs, and it
 * used to be the run's own record: the annotator was installed only for a run
 * that was itself a delivery (the F8 known limit, ruled 2026-09-04). The
 * 0.3.194 shakedown read the consequence off the provider payload (N1): a
 * teammate turn delivered to an IDLE receiver was marked on both requests of
 * the run it arrived in and bare on every request of every run after, while the
 * same session's mid-turn deliveries kept their markers throughout -- not
 * because they were re-attributed, but because `formatMidTurnSteerText` writes
 * the marker into the steered envelope's own text, so replaying the text
 * replays the marker. So the annotator is installed unconditionally now and
 * reads records alone. A payload carrying no incoming record is returned as the
 * same array, so a session that has never had a teammate turn sends the bytes
 * it always sent.
 *
 * A REMOTE SPEAKER'S TAG NAMES THEIR CONTACT when the caller hands in a
 * resolver (`a2a/conversation/speaker-label.ts`): the contact's current name,
 * agent or person, ✓ for a verified channel, and the handle. The resolver reads
 * once per turn and remembers, so this loop still costs field reads for every
 * message that is not a peer's; without one, the tag is the stored name alone.
 *
 * THE AGENT'S OWN SENDS ARE MARKED TOO, though they are not incoming. An
 * outgoing row is a user-role row carrying a record, because the card is drawn
 * from it, and unmarked it read to the model as its operator speaking
 * (`buildTeamChatOutgoingModelMarker` says what that cost live). Same rule as
 * above: the row's own record decides, and nothing else. Since 2026-09-29 the
 * history leaves the transcript's copies of the agent's sends out altogether
 * (`isTeamChatOutgoingMirror`, the 0.3.274 shakedown), so this is the marking
 * for an outgoing row that reaches a request any other way.
 *
 * THE TEXT NEVER DECIDES. A row whose words begin with a label of ours is
 * labeled like any other, from its record. A message steered into a running
 * turn carries its header and label in its own text and reaches this boundary
 * with no record, so it is not labeled again; a copy labeled here is stamped
 * (`sender-record.ts`), so neither is that. An outside sender's words are read
 * through `neutralizeOutsideText`, so a header of ours in them reads as theirs.
 */

/**
 * Who a remote author is in the directory, or undefined for the stored name
 * alone. `conversationRef`, when given, is the conversation the row belongs to
 * (`speaker-label.ts` says how it narrows the match).
 */
export type RemoteSpeakerLookup = (
  author: TeamChatRemoteAuthor,
  conversationRef?: string,
) => RemoteSpeakerContact | undefined;

/** The line a message's own persisted record calls for, when it calls for one. */
function ownTeamChatRecordMarker(
  message: Record<string, unknown>,
  resolveSpeaker: RemoteSpeakerLookup | undefined,
): string | undefined {
  const record: TeamChatRecord | undefined = normalizeTeamChatRecord(message.teamChat);
  if (record?.direction === "incoming") {
    return buildTeamChatModelMarker(
      record,
      record.remoteAuthor && resolveSpeaker ? resolveSpeaker(record.remoteAuthor) : undefined,
    );
  }
  if (record?.direction === "outgoing") {
    const toOtherSide = isA2aPeerSendRecord(record);
    // Whom a send to the other side went to, as the handle the agent addresses
    // them by: the row's recipient on the row's own conversation.
    const recipient =
      toOtherSide && record.remoteRecipient && resolveSpeaker
        ? resolveSpeaker(record.remoteRecipient, record.toConversation)
        : undefined;
    return buildTeamChatOutgoingModelMarker({
      toAgentId: record.toAgentId,
      toOtherSide,
      ...(recipient?.handle ? { toHandle: recipient.handle } : {}),
    });
  }
  return undefined;
}

type MessageText = {
  /** The copy with `marker` in front of the leading text and each of the sender's texts read through `words`. */
  label: (marker: string, words: (text: string) => string) => AgentMessage;
};

/** The message's leading model-visible text, with the writer that puts it back. */
function readAnnotatableText(message: Record<string, unknown>): MessageText | undefined {
  const content = message.content;
  if (typeof content === "string") {
    return {
      label: (marker, words) => ({ ...message, content: `${marker}\n\n${words(content)}` }) as AgentMessage,
    };
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  // A typed system entry's block is never the speaker's: the history merges consecutive user entries when it loads,
  // so on a replay a teammate's message can arrive holding the system entries written before it in its turn (a model
  // switch, a media note), while the live request, merged only after this ran, attributed the teammate's own block.
  // Attributing the first text block regardless put the header on the system entry on every replay, an edit inside
  // the turn's first message that rewrote the whole message cache on the session's second turn (A-1125-69).
  const isSendersText = (block: unknown): block is { type: "text"; text: string } =>
    block !== null &&
    typeof block === "object" &&
    !Array.isArray(block) &&
    (block as { type?: unknown }).type === "text" &&
    typeof (block as { text?: unknown }).text === "string" &&
    !isSystemEntryTextBlock(block);
  const textIndex = content.findIndex(isSendersText);
  if (textIndex === -1) {
    // A message with no words of its own, such as an image: the label stands in front of it.
    return content.length === 0
      ? undefined
      : { label: (marker) => ({ ...message, content: [{ type: "text", text: marker }, ...content] }) as AgentMessage };
  }
  return {
    label: (marker, words) => {
      const nextContent = content.map((block, index) => {
        if (!isSendersText(block)) {
          return block;
        }
        const text = words(block.text);
        return index === textIndex ? { ...block, text: `${marker}\n\n${text}` } : { ...block, text };
      });
      return { ...message, content: nextContent } as AgentMessage;
    },
  };
}

/** Add teammate attribution to the provider copy without changing session state. */
export function annotateIncomingTeamChatMessagesForModel(
  messages: AgentMessage[],
  resolveSpeaker?: RemoteSpeakerLookup,
): AgentMessage[] {
  let annotated: AgentMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] as unknown as Record<string, unknown>;
    // Field reads, cheapest first, before anything is normalized, read or
    // allocated. This walks every message of every provider request of every
    // run, so a payload with neither a teammate turn nor a peer's message in it
    // has to cost that and nothing more.
    if (!awaitsSenderLabel(message)) {
      continue;
    }
    const provenance = message.provenance as Record<string, unknown> | undefined;
    // A local source that is not a person (an app on the API, #772; a flow,
    // #770) is named by its own provenance, like a peer, and is never the
    // operator typing.
    const localSourceMarker = localSourceModelMarker(provenance);
    // The peer's own author wins when the message carries one: it is the
    // stronger claim about who actually spoke, and a record beside it names
    // this instance's handle for the conversation rather than the speaker.
    const remoteAuthor = localSourceMarker ? undefined : readRemotePeerAuthor(provenance);
    const recordMarker =
      localSourceMarker || remoteAuthor ? undefined : ownTeamChatRecordMarker(message, resolveSpeaker);
    // A peer whose author cannot be read is still a peer, and its label says no more than that.
    const unnamedPeerMarker = provenance?.kind === "remote_peer" ? UNNAMED_REMOTE_AUTHOR_MODEL_MARKER : undefined;
    // And the one voice in such a chat that IS the operator here: the owner,
    // writing privately in a chat another instance opened. Without a line of
    // its own it reaches the model bare, between two messages that each say
    // "not the operator here", and was read as the other person's.
    const marker =
      localSourceMarker ??
      (remoteAuthor
        ? buildRemoteAuthorModelMarker(remoteAuthor, resolveSpeaker?.(remoteAuthor))
        : (recordMarker ??
          unnamedPeerMarker ??
          (isHostedOwnerInputProvenance(provenance) ? OWNER_PRIVATE_AUTHOR_MODEL_MARKER : undefined)));
    if (!marker) {
      continue;
    }
    const text = readAnnotatableText(message);
    if (!text) {
      continue;
    }
    const recordAuthor = recordMarker ? normalizeTeamChatRecord(message.teamChat)?.remoteAuthor : undefined;
    const author = remoteAuthor ?? recordAuthor;
    const outside =
      localSourceMarker !== undefined ||
      (author !== undefined ? isOutsideAuthor(author) : provenance?.kind === "remote_peer");
    annotated ??= messages.slice();
    annotated[index] = markSenderLabeled(text.label(marker, outside ? neutralizeOutsideText : (words) => words));
  }
  return annotated ?? messages;
}

/** A turn's input under its sender's label, when what is recorded of the sender calls for one. */
export function labelInputForModel(
  text: string,
  record: { provenance?: InputProvenance; teamChat?: TeamChatRecord },
  resolveSpeaker?: RemoteSpeakerLookup,
): string {
  const input = { role: "user", content: text, timestamp: 0, ...record } as AgentMessage;
  const [labeled] = annotateIncomingTeamChatMessagesForModel([input], resolveSpeaker);
  return (labeled as { content: string }).content;
}

/**
 * Apply teammate attribution at the provider boundary, never to session state.
 *
 * Takes no record: what is attributed is decided per message, from the records
 * the payload carries, on every run of every session. `resolveSpeaker` is the
 * run's own (made once per turn), so every request of the turn tags a remote
 * speaker the same way.
 */
export function wrapStreamFnAnnotateIncomingTeamChat(baseFn: StreamFn, resolveSpeaker?: RemoteSpeakerLookup): StreamFn {
  return (model, context, options) => {
    const messages = (context as unknown as { messages?: unknown })?.messages;
    if (!Array.isArray(messages)) {
      return baseFn(model, context, options);
    }
    const annotated = annotateIncomingTeamChatMessagesForModel(messages as AgentMessage[], resolveSpeaker);
    if (annotated === messages) {
      return baseFn(model, context, options);
    }
    const nextContext = {
      ...(context as unknown as Record<string, unknown>),
      messages: annotated,
    } as unknown;
    return baseFn(model, nextContext as typeof context, options);
  };
}

/** Merge neighboring user messages of a request whose messages are labeled (`mergeConsecutiveUserMessages`). */
export function wrapStreamFnMergeUserMessages(baseFn: StreamFn): StreamFn {
  return (model, context, options) => {
    const messages = context.messages as unknown as AgentMessage[];
    const merged = mergeConsecutiveUserMessages(messages);
    if (merged === messages) {
      return baseFn(model, context, options);
    }
    // Finalized again, so the texts of one message stay apart.
    const nextContext = { ...context, messages: finalizeSystemMessagesForModel(merged) } as unknown;
    return baseFn(model, nextContext as typeof context, options);
  };
}
