/**
 * Tool: operator_ask
 *
 * Two-way. Posts a question to the operator via every configured channel
 * (in-app always mirrored) and polls briefly for a reply. If no reply in the
 * poll window, returns { status: "pending" } and the caller can poll
 * operator.getRequest to await the answer.
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `easy/plugin-sdk/easy-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import { askOperator, getOperatorRequest, type Urgency } from "../../../channels/operator/registry.js";

const OperatorAskInput = {
  type: "object",
  required: ["question"],
  properties: {
    question: {
      type: "string",
      description: "The question to put to the human operator.",
    },
    context: {
      type: "string",
      description: "Optional additional context the operator may need to answer.",
    },
    urgency: {
      type: "string",
      enum: ["critical", "normal", "fyi"],
      description: "Routing hint. 'critical' fans out to every configured urgent-tier channel. Default: normal.",
    },
    timeoutMs: {
      type: "number",
      description:
        "Optional deadline. After this duration, the request is marked timed_out. In-flow asks should usually let the flow's own timer manage this.",
    },
  },
} as const;

const DEFAULT_POLL_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;

export function createOperatorAskTool(agentId?: string, sessionKey?: string) {
  return {
    name: "operator_ask",
    label: "Ask Operator",
    description:
      "Ask the human operator a question and wait briefly for a reply. Routes to every configured channel (Telegram, Slack, in-app, etc.). If the operator does not reply within ~60s, returns status: 'pending' and the caller can poll operator.getRequest for the answer.",
    parameters: OperatorAskInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        question: string;
        context?: string;
        urgency?: Urgency;
        timeoutMs?: number;
      };

      const { requestId, token, notifiedChannels, failedChannels } = await askOperator({
        question: input.question,
        context: input.context,
        source: { kind: "agent", agentId: agentId ?? "unknown", sessionKey },
        urgency: input.urgency ?? "normal",
        timeoutMs: input.timeoutMs,
      });

      // Poll for up to DEFAULT_POLL_MS for a reply.
      const deadline = Date.now() + DEFAULT_POLL_MS;
      while (Date.now() < deadline) {
        const current = getOperatorRequest(requestId);
        if (!current) {
          break;
        }
        if (current.status === "answered") {
          return ok({
            requestId,
            token,
            status: "answered",
            answer: current.answer,
            answeredVia: current.answeredVia,
            notifiedChannels,
            failedChannels,
          });
        }
        if (current.status === "cancelled" || current.status === "timed_out") {
          return ok({
            requestId,
            token,
            status: current.status,
            notifiedChannels,
            failedChannels,
          });
        }
        await sleep(POLL_INTERVAL_MS);
      }

      return ok({
        requestId,
        token,
        status: "pending",
        notifiedChannels,
        failedChannels,
        hint: "Poll operator.getRequest({requestId}) to retrieve the answer when the operator replies.",
      });
    },
  };
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
