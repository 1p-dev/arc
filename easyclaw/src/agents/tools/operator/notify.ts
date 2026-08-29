/**
 * Tool: operator_notify
 *
 * One-way. Sends a message to the operator across every configured channel
 * (in-app always mirrored). Does not wait for or expect a reply. If a reply
 * is wanted, use operator_ask instead.
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `easy/plugin-sdk/easy-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import {
  askOperator,
  cancelOperatorRequest,
  type Urgency,
} from "../../../channels/operator/registry.js";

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
      enum: ["critical", "normal", "fyi"],
      description: "Routing hint. Default: normal.",
    },
  },
} as const;

export function createOperatorNotifyTool(agentId?: string) {
  return {
    name: "operator_notify",
    label: "Notify Operator",
    description:
      "Send a one-way notification to the operator across every configured channel (Telegram, Slack, in-app, etc.). Does NOT wait for a reply. Use operator_ask if a reply is needed.",
    parameters: OperatorNotifyInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as { message: string; urgency?: Urgency };

      const { requestId, notifiedChannels, failedChannels } = await askOperator({
        question: input.message,
        source: { kind: "agent", agentId: agentId ?? "unknown" },
        urgency: input.urgency ?? "normal",
        // One-way alert -- no reply expected, so suppress the
        // "reply to this message" footer on external channels.
        expectReply: false,
      });

      // Close immediately -- notifications don't wait for a reply. The row
      // stays for audit.
      await cancelOperatorRequest({ requestId, reason: "notify_only" });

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
