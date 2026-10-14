/**
 * Tool: operator_notify
 *
 * One-way. Sends a message to the operator across every configured channel
 * (in-app always mirrored). Does not wait for or expect a reply. If a reply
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

import { notifyOperator, type Urgency } from "../../../channels/operator/registry.js";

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

export function createOperatorNotifyTool(agentId?: string, sessionKey?: string) {
  return {
    name: "operator_notify",
    label: "Notify Operator",
    description:
      "Send a one-way notification to the operator across every configured channel (Telegram, Slack, in-app, etc.). Does NOT wait for a reply. Use operator_ask when a reply is needed and your tool policy includes it.",
    parameters: OperatorNotifyInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as { message: string; urgency?: Urgency };

      // One-way: no reply mark, closed at once, the row kept for audit.
      const { notifiedChannels, failedChannels } = await notifyOperator({
        message: input.message,
        source: { kind: "agent", agentId: agentId ?? "unknown", ...(sessionKey ? { sessionKey } : {}) },
        urgency: input.urgency ?? "normal",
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
