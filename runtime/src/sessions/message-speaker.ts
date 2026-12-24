import { isA2aPeerSendRecord } from "../a2a/conversation/peer-send.js";
import { extractInboundSenderLabel } from "../auto-reply/reply/strip-inbound-meta.js";
import { TELEPHONY_SENDER_NAME } from "../voice/telephony/caller-name.js";
import { localSourceModelMarker, normalizeInputProvenance, readFlowInputSource } from "./input-provenance.js";
import {
  buildRemoteAuthorModelMarker,
  OWNER_PRIVATE_AUTHOR_MODEL_MARKER,
  UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
} from "./remote-author.js";
import { isTypedSystemEntry } from "./system-entry-reader.js";
import { buildTeamChatModelMarker, normalizeTeamChatRecord } from "./team-chat.js";

/**
 * Who wrote a user-role transcript row, as every reader of a chat names it.
 *
 * A user row is not always the operator. A teammate's message and the agent's
 * own teammate send are user rows (the card is drawn from them), and so are a
 * job's brief, a subagent's announcement, a person or agent on a connected
 * instance, a coding harness over MCP, an app on the API and a flow. A reader
 * that goes by role alone files every one of them as the operator's words:
 * `session_digest` put a teammate's reply under "### Operator" and the reminder
 * context wrote it as "- User:" (the 0.3.274 shakedown).
 *
 * The names are the tags the model itself reads for the same rows
 * (`pi-embedded-runner/team-chat-model-context.ts`), in the same order of
 * precedence, without the brackets and without a contact, since a reader has
 * no live turn to resolve one. The agent's own send is named from the chat's
 * side ("Agent"), not the model's ("you"), because the agent reading it may be
 * another one. Typed system entries are not speakers at all: readers ask
 * `isTypedSystemEntry` first (`./system-entry-reader.ts`).
 */

/** What a reader calls the operator's own words. */
export const OPERATOR_SPEAKER_LABEL = "User";

/** A local agent's words that carry no record of which agent sent them. */
export const OTHER_AGENT_SPEAKER_LABEL = "another agent, not the operator";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function unbracketed(marker: string): string {
  return marker.slice(1, -1);
}

/**
 * Who wrote a user row, as a kind rather than a name: the facts a reader with
 * no live turn can still tell apart, and what the search index stores beside
 * each row (`gateway/sessions-history-http.ts`, review of audit item A3, S4).
 * `operator` is the answer only when nothing on the row names anybody else.
 */
export type UserSpeakerKind =
  | "operator"
  | "owner"
  | "teammate"
  | "agent_send"
  | "other_agent"
  | "remote_peer"
  | "app"
  | "flow"
  /** Someone on a phone call: the caller block `buildCallerTurn` writes heads the row, or its label was read off it. */
  | "phone_caller";

/**
 * The user kinds whose words come from outside this instance's people and
 * agents: a connected instance or a public link (`remote_peer`), an app on the
 * API, a flow (which can carry a webhook's or a visitor's text). Readers show
 * them fenced as untrusted, search and history alike (review of A3, round 2, S3).
 */
export const STRANGER_USER_SPEAKER_KINDS: ReadonlySet<UserSpeakerKind> = new Set([
  "remote_peer",
  "app",
  "flow",
  "phone_caller",
]);

/** The text of a user row: its string content, or its text blocks joined. */
function userRowText(record: Record<string, unknown>): string {
  const content = record.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block && typeof block === "object" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
}

/**
 * The caller's label when the row is a phone caller's words (`voice/telephony/caller-turn.ts`): `Caller`, or
 * `Caller (<number>)`. A call after the owner's PIN is stored the same way, so it reads as a caller too. A page of
 * history no longer holds the block: it is stripped and its label kept as `senderLabel` (`gateway/chat-sanitize.ts`).
 */
function phoneCallerLabel(record: Record<string, unknown>): string | undefined {
  const stamped = typeof record.senderLabel === "string" ? record.senderLabel.trim() : "";
  const label = stamped || extractInboundSenderLabel(userRowText(record));
  return label && (label === TELEPHONY_SENDER_NAME || label.startsWith(`${TELEPHONY_SENDER_NAME} (`))
    ? label
    : undefined;
}

/** One classification for both the kind and the label, so the two cannot disagree. */
function classifyUserSpeaker(record: Record<string, unknown>): { kind: UserSpeakerKind; label: string } {
  // An app on the API (#772) or a flow (#770): a local source, named by its own tag.
  const localSource = localSourceModelMarker(record.provenance);
  if (localSource) {
    return { kind: readFlowInputSource(record.provenance) ? "flow" : "app", label: unbracketed(localSource) };
  }
  const provenance = normalizeInputProvenance(record.provenance);
  if (provenance?.kind === "remote_peer") {
    return {
      kind: "remote_peer",
      label: unbracketed(
        provenance.remoteAuthor
          ? buildRemoteAuthorModelMarker(provenance.remoteAuthor)
          : UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
      ),
    };
  }
  const teamChat = normalizeTeamChatRecord(record.teamChat);
  if (teamChat?.direction === "incoming") {
    return { kind: "teammate", label: unbracketed(buildTeamChatModelMarker(teamChat)) };
  }
  if (teamChat?.direction === "outgoing") {
    return {
      kind: "agent_send",
      label: isA2aPeerSendRecord(teamChat)
        ? "Agent, sent to the other side"
        : `Agent, sent to agent ${JSON.stringify(teamChat.toAgentId)}`,
    };
  }
  const caller = phoneCallerLabel(record);
  if (caller) {
    return { kind: "phone_caller", label: `${caller}, on the phone` };
  }
  if (provenance?.localAuthor?.kind === "owner") {
    return { kind: "owner", label: unbracketed(OWNER_PRIVATE_AUTHOR_MODEL_MARKER) };
  }
  if (teamChat || provenance?.kind === "inter_session") {
    return { kind: "other_agent", label: OTHER_AGENT_SPEAKER_LABEL };
  }
  return { kind: "operator", label: OPERATOR_SPEAKER_LABEL };
}

/** The speaker of a user-role row: `User` for the operator, and a name that says so for anybody else. */
export function userSpeakerLabel(message: unknown): string {
  return classifyUserSpeaker(asRecord(message) ?? {}).label;
}

/** The kind of speaker of a user-role row (`UserSpeakerKind`). */
export function userSpeakerKind(message: unknown): UserSpeakerKind {
  return classifyUserSpeaker(asRecord(message) ?? {}).kind;
}

/** The speaker kind of any transcript row: a user kind, or the agent, the platform or a tool. */
export type MessageSpeakerKind = UserSpeakerKind | "agent" | "system" | "tool";

/** Who wrote any transcript row, or undefined for a row that is no message. */
export function messageSpeakerKind(message: unknown): MessageSpeakerKind | undefined {
  const record = asRecord(message);
  if (!record || typeof record.role !== "string") {
    return undefined;
  }
  if (isTypedSystemEntry(record) || record.role === "system") {
    return "system";
  }
  if (record.role === "assistant") {
    return "agent";
  }
  if (record.role === "user") {
    return userSpeakerKind(record);
  }
  return "tool";
}

/** Is this row the operator's own words: a user row that is neither a typed system entry nor anybody else's? */
export function isOperatorMessage(message: unknown): boolean {
  const record = asRecord(message);
  return record?.role === "user" && !isTypedSystemEntry(record) && userSpeakerLabel(record) === OPERATOR_SPEAKER_LABEL;
}
