/**
 * Tool: operator_answer
 *
 * Pass the operator's answer to a question another chat asked, from the
 * channel conversation the question was delivered into. The operator wrote
 * something here that answers it, but not in a way the runtime could tie to
 * the question by itself (a plain message while several were open); this
 * conversation's agent, having made sure which question it answers, hands it
 * on. The answer then reaches the asking chat exactly as a direct reply would.
 *
 * Refused for a question that was not delivered into the calling chat: an
 * agent cannot answer for the operator anywhere the operator was not asked.
 * Refused, too, for the rest of a turn a share member's words have joined
 * (`agents/share-member-turn.ts`): the operator answers it themselves.
 * `channels/operator/open-questions.ts` tells the conversation what is open.
 */

import { isOperatorAnswerBlockedForRun } from "../../../channels/operator/operator-answer-run-gate.js";
import { answerOperatorRequestFromConversation, getOperatorRequest } from "../../../channels/operator/registry.js";
import { describeOperatorRequestSource } from "../../../channels/operator/request-entries.js";
import type { PlayerOneConfig } from "../../../config/types.player-one.js";
import { isChannelOperatorIdentity } from "../../../infra/exec-approval-chat-approver.js";
import { deriveSessionChatType } from "../../../sessions/session-key-utils.js";
import { SHARE_MEMBER_IN_TURN, shareMemberWordsInTurn } from "../../share-member-turn.js";
import { toolRefusalResult } from "../registry/tool-result.js";

const NOT_OPERATOR_REFUSAL = "Only the operator can answer operator questions.";
const NOT_OPERATOR_TURN_REFUSAL =
  "This turn was not started by the operator, so it cannot answer operator questions. The question is still open; the operator can answer here, with the button, or in the Inbox.";

export type OperatorAnswerCallerContext = {
  /** The session the calling turn runs in. */
  sessionId?: string;
  cfg?: PlayerOneConfig;
  messageChannel?: string;
  accountId?: string;
  senderId?: string;
  senderIsOwner?: boolean;
  runId?: string;
  groupId?: string | null;
};

const OperatorAnswerInput = {
  type: "object",
  required: ["requestId", "answer"],
  properties: {
    requestId: {
      type: "string",
      description: "The open question's request id, from the list of open questions in this conversation.",
    },
    answer: {
      type: "string",
      description:
        "The operator's answer, in their words. For a question with choices, the choice's text or its number.",
    },
  },
} as const;

export function createOperatorAnswerTool(sessionKey?: string, caller?: OperatorAnswerCallerContext) {
  return {
    name: "operator_answer",
    label: "Pass on the operator's answer",
    description:
      "Pass the operator's answer to an open question that another chat sent to them and that was delivered into this conversation. Use it only when the operator's message here answers that question and you are sure which one; if you are not, ask the operator first.",
    parameters: OperatorAnswerInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const requestId = typeof params.requestId === "string" ? params.requestId.trim() : "";
      const answer = typeof params.answer === "string" ? params.answer.trim() : "";
      if (!requestId || !answer || !sessionKey) {
        return ok({ ok: false, error: "missing_param" });
      }
      // Whoever asks, and before any question is looked up: the answer says nothing about the question named.
      if (shareMemberWordsInTurn(caller?.sessionId)) {
        return toolRefusalResult(SHARE_MEMBER_IN_TURN.code, SHARE_MEMBER_IN_TURN.message);
      }
      // Only the operator by owner identity may answer an operator question,
      // whatever session carries it (T-1207, same check as #1059's isApprovalOperator).
      // Checked before any delivery/request lookup so non-operators in a group
      // get a plain refusal and cannot probe or settle questions.
      const chatType = deriveSessionChatType(sessionKey);
      const isGroup = Boolean(caller?.groupId?.trim()) || chatType === "group" || chatType === "channel";
      if (
        !isChannelOperatorIdentity({
          channel: caller?.messageChannel?.trim() ?? "",
          accountId: caller?.accountId,
          senderId: caller?.senderId,
          senderIsOwner: caller?.senderIsOwner,
          isGroup,
          conversationId: caller?.groupId?.trim() || undefined,
          cfg: caller?.cfg,
        })
      ) {
        return toolRefusalResult("owner_only", NOT_OPERATOR_REFUSAL);
      }
      if (isOperatorAnswerBlockedForRun(caller?.runId)) {
        return toolRefusalResult("owner_only", NOT_OPERATOR_TURN_REFUSAL);
      }
      const result = await answerOperatorRequestFromConversation({
        requestId,
        answer,
        sessionKey,
        operatorVerified: true,
      });
      if (!result.ok) {
        return ok({ ok: false, error: result.error ?? "not_answered" });
      }
      const request = result.request ?? getOperatorRequest(requestId);
      return ok({
        ok: true,
        requestId,
        answer: request?.answer ?? answer,
        passedTo: request ? describeOperatorRequestSource(request.source) : undefined,
      });
    },
  };
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}
