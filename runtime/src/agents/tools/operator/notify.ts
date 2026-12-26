/**
 * Tool: operator_notify
 *
 * One-way. Sends a message to the operator according to their active mode
 * (inbox always records; the mode picks which channels deliver). Does not wait for or expect a reply. If a reply
 * is wanted, operator_ask is the two-way tool -- but it is a main/coordinator
 * grant, not a floor name like this one, so the description below points at it
 * conditionally. A worker, support or sandboxed agent reading an unconditional
 * "use operator_ask" is sent at a tool its policy refuses.
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `player-one/plugin-sdk/player-one-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import { notifyOperator } from "../../../channels/operator/registry.js";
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
import { isAgentJailed } from "../../policy/local-resource-principal.js";
import { PlatformRefusalError } from "../tool-refusal.js";

const OperatorNotifyInput = {
  type: "object",
  required: ["message"],
  properties: {
    message: {
      type: "string",
      description: "The notification text the operator should see.",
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
  },
} as const;

export function createOperatorNotifyTool(
  agentId?: string,
  sessionKey?: string,
  caller?: WorkspaceCallerContext,
  checkWorkspaceLink?: WorkspaceLinkAccessChecker,
) {
  return {
    name: "operator_notify",
    label: "Notify Operator",
    description:
      "Send a one-way notification to the operator across every configured channel (Telegram, Slack, in-app, etc.). Does NOT wait for a reply. Use operator_ask when a reply is needed and your tool policy includes it.",
    parameters: OperatorNotifyInput,
    async execute(_id: string, params: Record<string, unknown>) {
      // A sandboxed agent does not have this tool (operator ruling,
      // 2026-10-20): its turns are a public visitor's, and a push to the
      // operator is not theirs to word. The floor, the ceiling and every turn's
      // allow list leave it out; this is the refusal for a path that did not.
      if (isAgentJailed(agentId, { sessionKey })) {
        throw new PlatformRefusalError(
          "operator_notify is not available to a sandboxed agent. Record what the owner should know with suggestion_record.",
        );
      }
      const input = params as { message: string; urgency?: unknown; reason?: unknown };
      if (input.urgency !== undefined && !isAcceptedNotificationLevel(input.urgency)) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: "bad_urgency",
                message:
                  "urgency must be 'urgent', 'normal', or 'low' (legacy aliases 'critical', 'quiet', 'fyi' are also accepted).",
              }),
            },
          ],
        };
      }
      const level = normalizeNotificationLevel(typeof input.urgency === "string" ? input.urgency : undefined);
      const reasonCheck = validateUrgentReason(level, input.reason);
      if (!reasonCheck.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                error: reasonCheck.error,
                message: reasonCheck.message,
              }),
            },
          ],
        };
      }
      const wsCheck = await checkOperatorTextWorkspaceLinksAccess(
        [input.message, reasonCheck.reason],
        caller ?? { agentId, sessionKey },
        checkWorkspaceLink,
      );
      if (!wsCheck.ok) {
        throw new PlatformRefusalError(`Cannot link a workspace this agent cannot reach (${wsCheck.message}).`);
      }

      // One-way: no reply mark, closed at once, the row kept for audit.
      const { notifiedChannels, failedChannels } = await notifyOperator({
        message: input.message,
        source: { kind: "agent", agentId: agentId ?? "unknown", ...(sessionKey ? { sessionKey } : {}) },
        urgency: level,
        ...(reasonCheck.reason ? { reason: reasonCheck.reason } : {}),
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              notified: notifiedChannels.length > 0,
              channels: notifiedChannels,
              failedChannels,
            }),
          },
        ],
      };
    },
  };
}
