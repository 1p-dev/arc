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
 * `channels/operator/open-questions.ts` tells the conversation what is open.
 */

import { answerOperatorRequestFromConversation, getOperatorRequest } from "../../../channels/operator/registry.js";
import { describeOperatorRequestSource } from "../../../channels/operator/request-entries.js";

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

export function createOperatorAnswerTool(sessionKey?: string) {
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
      const result = await answerOperatorRequestFromConversation({ requestId, answer, sessionKey });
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
