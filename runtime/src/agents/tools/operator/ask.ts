/**
 * Tool: operator_ask
 *
 * Two-way. Posts a question to the operator according to their active mode
 * (inbox always records; the mode picks which channels deliver) and polls briefly for a reply. If no reply in the
 * poll window, returns { status: "pending" }; the answer, whenever and
 * wherever the operator gives it, is then delivered to the asking chat as an
 * `operator-request` system turn (`channels/operator/request-entries.ts`).
 * An ask with no deadline of its own expires after 24 hours.
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `player-one/plugin-sdk/player-one-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import { MCP_CHANNEL_ID } from "../../../canon/channel-ids.js";
import { sanitizeAnswerPersonForModel } from "../../../channels/operator/answer-person.js";
import { recommendationTooLong } from "../../../channels/operator/choices.js";
import {
  askOperator,
  endOperatorInlineWait,
  getOperatorRequest,
  type OperatorRequest,
} from "../../../channels/operator/registry.js";
import {
  ACCEPTED_NOTIFICATION_LEVELS,
  isAcceptedNotificationLevel,
  normalizeNotificationLevel,
  validateUrgentReason,
} from "../../../notifications/index.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import {
  checkOperatorTextWorkspaceLinksAccess,
  type WorkspaceLinkAccessChecker,
} from "../../../workspaces/card-workspace-links.js";
import { operatorJoinsRun } from "../../turn-origin.js";
import { RECOMMENDATION_DESCRIPTION, RECOMMENDATION_TOO_LONG } from "./questions.js";

const OperatorAskInput = {
  type: "object",
  required: ["question"],
  properties: {
    question: {
      type: "string",
      description: "The question to put to the human operator, in one line.",
    },
    context: {
      type: "string",
      description:
        "Context the operator needs to answer, in one to three short lines: what it is about, and what happens if nobody answers. Your recommendation goes in recommendation, not here. A link goes on its own line; no internal ids. It shows under the question in the bell, the organisation pop-up and the live arc's Needs you card. The communication skill has an example.",
    },
    options: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional choices, two to ten short ones. The operator gets them as buttons where the channel has buttons and as a numbered list elsewhere; the answer is the chosen option's text, or the operator's own words if they write something else.",
    },
    recommendation: {
      type: "string",
      description: RECOMMENDATION_DESCRIPTION,
    },
    urgency: {
      type: "string",
      enum: [...ACCEPTED_NOTIFICATION_LEVELS],
      description:
        "How important this is: 'urgent' (requires a one-line reason), 'normal' (default), or 'low'. Legacy aliases ('critical', 'quiet', 'fyi') are still accepted for two releases.",
    },
    reason: {
      type: "string",
      description:
        "Required when urgency is 'urgent' (or legacy 'critical'): a one-line reason explaining why this needs the operator now (shown to them, max 200 characters).",
    },
    timeoutMs: {
      type: "number",
      description:
        "Optional deadline. After this duration, the request is marked timed_out. Default: 24 hours. In-flow asks should usually let the flow's own timer manage this.",
    },
    hold: {
      type: "boolean",
      description:
        "Set true when asking live in this chat. Stores the question hidden from the inbox with no notification until settled in chat or released after the hold timeout or session end.",
    },
  },
} as const;

const DEFAULT_POLL_MS = 60_000;
const POLL_INTERVAL_MS = 1_000;

export function createOperatorAskTool(
  agentId?: string,
  sessionKey?: string,
  caller?: WorkspaceCallerContext,
  checkWorkspaceLink?: WorkspaceLinkAccessChecker,
  runId?: string,
) {
  return {
    name: "operator_ask",
    label: "Ask Operator",
    description:
      "Ask the human operator a question and wait briefly for a reply. Routes to every configured channel (Telegram, Slack, in-app, etc.). If the operator does not reply within ~60s, returns status: 'pending', and their answer is delivered to this chat whenever it arrives. The question expires after 24 hours unless you set timeoutMs.",
    parameters: OperatorAskInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        question: string;
        context?: string;
        options?: string[];
        recommendation?: unknown;
        urgency?: unknown;
        reason?: unknown;
        timeoutMs?: number;
        hold?: unknown;
      };
      if (input.urgency !== undefined && !isAcceptedNotificationLevel(input.urgency)) {
        return ok({
          ok: false,
          error: "bad_urgency",
          message:
            "urgency must be 'urgent', 'normal', or 'low' (legacy aliases 'critical', 'quiet', 'fyi' are also accepted).",
        });
      }
      const level = normalizeNotificationLevel(typeof input.urgency === "string" ? input.urgency : undefined);
      const reasonCheck = validateUrgentReason(level, input.reason);
      if (!reasonCheck.ok) {
        return ok({ ok: false, error: reasonCheck.error, message: reasonCheck.message });
      }
      const recommendation = typeof input.recommendation === "string" ? input.recommendation : undefined;
      if (recommendationTooLong(recommendation)) {
        return ok({ ok: false, error: "recommendation_too_long", message: RECOMMENDATION_TOO_LONG });
      }
      const wsCheck = await checkOperatorTextWorkspaceLinksAccess(
        [input.question, input.context, reasonCheck.reason],
        caller ?? { agentId, sessionKey },
        checkWorkspaceLink,
      );
      if (!wsCheck.ok) {
        return ok({ ok: false, error: "workspace_access_denied", code: wsCheck.code, message: wsCheck.message });
      }

      const operatorJoined = operatorJoinsRun(runId);
      const hold = input.hold === true;
      const { requestId, token, notifiedChannels, failedChannels, heldUntil } = await askOperator({
        question: input.question,
        context: input.context,
        ...(Array.isArray(input.options) ? { options: input.options } : {}),
        ...(recommendation?.trim() ? { recommendation } : {}),
        source: { kind: "agent", agentId: agentId ?? "unknown", sessionKey },
        urgency: level,
        ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
        timeoutMs: input.timeoutMs,
        ...(hold ? { hold: true } : {}),
        // While this call waits, it returns the answer itself; after, the
        // answer goes to the chat instead. Never both. Held asks return at once.
        inlineWait: !hold,
      });

      if (hold && heldUntil) {
        return ok({
          requestId,
          token,
          status: "held",
          held: true,
          heldUntil,
          notifiedChannels,
          failedChannels,
          hint: "Held hidden from the inbox while waiting in this chat. Settle with questions answered_here when the operator replies here; otherwise it releases into the inbox automatically.",
        });
      }

      const settled = (current: OperatorRequest | null) => {
        if (current?.status === "answered") {
          const answeredBy =
            current.answeredVia === MCP_CHANNEL_ID
              ? undefined
              : sanitizeAnswerPersonForModel(current.answeredFrom?.person?.name);
          return ok({
            requestId,
            token,
            status: "answered",
            answer: current.answer,
            answeredVia: current.answeredVia,
            ...(answeredBy ? { answeredBy } : {}),
            notifiedChannels,
            failedChannels,
          });
        }
        if (
          current?.status === "cancelled" ||
          current?.status === "timed_out" ||
          current?.status === "dismissed" ||
          current?.status === "closed"
        ) {
          return ok({
            requestId,
            token,
            status: current.status,
            ...(current.outcome ? { outcome: current.outcome } : {}),
            notifiedChannels,
            failedChannels,
          });
        }
        return undefined;
      };

      // Poll for up to DEFAULT_POLL_MS for a reply.
      try {
        const deadline = Date.now() + DEFAULT_POLL_MS;
        while (Date.now() < deadline) {
          const current = getOperatorRequest(requestId);
          if (!current) {
            break;
          }
          const result = settled(current);
          if (result) {
            return result;
          }
          await sleep(POLL_INTERVAL_MS);
        }
      } finally {
        // The answer this call returns is the operator's word in the turn that asked, when they gave it themselves.
        if (endOperatorInlineWait(requestId)) {
          operatorJoined();
        }
      }
      // Once more, now the wait has ended: an answer recorded after the last
      // poll but before the wait ended was not delivered to the chat, so this
      // read is the only thing that returns it.
      const late = settled(getOperatorRequest(requestId));
      if (late) {
        return late;
      }

      return ok({
        requestId,
        token,
        status: "pending",
        notifiedChannels,
        failedChannels,
        hint: sessionKey
          ? "The operator has not answered yet. Their answer will be delivered to this chat when it arrives, so do not poll or ask again. The question expires if it is not answered in time."
          : "Poll operator.getRequest({requestId}) to retrieve the answer when the operator replies.",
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
