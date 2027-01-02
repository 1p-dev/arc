/**
 * The teammate card for the agent's own words to a share's members
 * (private-repo/1p/plans/shared-documents/ D10, A13; the operator's labelling ruling): the
 * descriptor a tool result carries as `details.teamChatMessages`, which the
 * session guard writes into this chat as the outgoing card and takes off the
 * result before the model reads it (`sessions/team-chat.ts`,
 * `agents/session-tool-result-guard.ts`). The model never reads the row: an
 * outgoing mirror is left out of its history, since the words are already in
 * its tool call.
 *
 * THE RECORD NAMES NO SESSION BUT THIS CHAT'S. It goes from this chat's agent
 * to this chat's agent (a peer's spelling never enters the local agent
 * namespace) with no `toSessionKey`, so neither the runtime's nor the UI's
 * reader takes it for a send to an A2A conversation this chat may also hold
 * (`isA2aPeerSendRecord`), and no A2A reply source carries the words to that
 * conversation's peer. Whom they went to is `remoteRecipient`, the member under
 * its foreign-agent label, when one member received them.
 *
 * A card is written only for words that reached somebody: a send no member
 * took (all unreachable, unconfirmed or refused) draws nothing, and the result says why.
 */

import { SHARE_TOOL_NAME } from "../../../canon/permission-requests-share.js";
import { type TurnOrigin, turnProvenanceStamp } from "../../../sessions/message-origin.js";
import type { TeamChatMessageDescriptor } from "../../../sessions/team-chat.js";
import type { ShareWordsOutcome } from "../../../sharing/files/words.js";
import { shareMemberRemoteAuthor } from "../../../sharing/labels.js";
import type { ShareRosterMember } from "../../../sharing/store-rows.js";

export function shareWordsCard(params: {
  agentId: string;
  sessionKey: string;
  shareId: string;
  messageId: string;
  text: string;
  recipients: readonly Pick<ShareWordsOutcome, "participantId" | "outcome">[];
  /** The roster this side holds, by participant id, for the recipient's label. */
  memberOf: (participantId: string) => ShareRosterMember | null;
  /** The sending turn, whose origin and scheduled jobs the card's message carries (`sessions/message-origin.ts`). */
  turn?: TurnOrigin;
}): TeamChatMessageDescriptor[] {
  const reached = params.recipients.filter(
    (recipient) => recipient.outcome === "taken_up" || recipient.outcome === "waiting",
  );
  if (reached.length === 0) {
    return [];
  }
  const only = reached.length === 1 && reached[0] ? params.memberOf(reached[0].participantId) : null;
  return [
    {
      message: params.text,
      teamChat: {
        threadId: `${SHARE_TOOL_NAME}:${params.shareId}`,
        replyId: params.messageId,
        fromAgentId: params.agentId,
        fromSessionKey: params.sessionKey,
        toAgentId: params.agentId,
        // A member's side wakes only on its own operator's say (D9, D10), so "wake" only when one took them up now.
        deliveryMode: reached.some((recipient) => recipient.outcome === "taken_up") ? "wake" : "next-turn",
        direction: "outgoing",
        ...(only ? { remoteRecipient: shareMemberRemoteAuthor(params.shareId, only) } : {}),
      },
      provenance: {
        kind: "inter_session",
        sourceSessionKey: params.sessionKey,
        sourceTool: SHARE_TOOL_NAME,
        ...turnProvenanceStamp(params.turn),
      },
    },
  ];
}
