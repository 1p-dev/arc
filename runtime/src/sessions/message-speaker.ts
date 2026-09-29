import { isA2aPeerSendRecord } from "../a2a/conversation/peer-send.js";
import { localSourceModelMarker, normalizeInputProvenance } from "./input-provenance.js";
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

/** The speaker of a user-role row: `User` for the operator, and a name that says so for anybody else. */
export function userSpeakerLabel(message: unknown): string {
  const record = asRecord(message) ?? {};
  // An app on the API (#772) or a flow (#770): a local source, named by its own tag.
  const localSource = localSourceModelMarker(record.provenance);
  if (localSource) {
    return unbracketed(localSource);
  }
  const provenance = normalizeInputProvenance(record.provenance);
  if (provenance?.kind === "remote_peer") {
    return unbracketed(
      provenance.remoteAuthor
        ? buildRemoteAuthorModelMarker(provenance.remoteAuthor)
        : UNNAMED_REMOTE_AUTHOR_MODEL_MARKER,
    );
  }
  const teamChat = normalizeTeamChatRecord(record.teamChat);
  if (teamChat?.direction === "incoming") {
    return unbracketed(buildTeamChatModelMarker(teamChat));
  }
  if (teamChat?.direction === "outgoing") {
    return isA2aPeerSendRecord(teamChat)
      ? "Agent, sent to the other side"
      : `Agent, sent to agent ${JSON.stringify(teamChat.toAgentId)}`;
  }
  if (provenance?.localAuthor?.kind === "owner") {
    return unbracketed(OWNER_PRIVATE_AUTHOR_MODEL_MARKER);
  }
  if (teamChat || provenance?.kind === "inter_session") {
    return OTHER_AGENT_SPEAKER_LABEL;
  }
  return OPERATOR_SPEAKER_LABEL;
}

/** Is this row the operator's own words: a user row that is neither a typed system entry nor anybody else's? */
export function isOperatorMessage(message: unknown): boolean {
  const record = asRecord(message);
  return record?.role === "user" && !isTypedSystemEntry(record) && userSpeakerLabel(record) === OPERATOR_SPEAKER_LABEL;
}
