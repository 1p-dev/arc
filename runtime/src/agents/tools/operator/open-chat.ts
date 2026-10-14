/**
 * Tool: operator_open_chat
 *
 * One-way. Drops a one-click notification into the operator's in-app bell that,
 * when clicked, opens a fresh chat with a chosen agent (defaults to the main
 * agent) and auto-sends a starting prompt. Use this to nudge the operator into
 * a guided conversation -- e.g. "Learn about the new memory systems" that opens
 * a chat asking "Explain the new memory systems layout and how I can use it?".
 *
 * In-app only: there is no clickable chat surface on external channels, so this
 * never fans out to Telegram/email/etc. If you just want to send the operator
 * a message, use operator_notify; if you need a reply, use operator_ask.
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `player-one/plugin-sdk/player-one-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import { notifyOpenChat } from "../../../channels/operator/registry.js";

const OperatorOpenChatInput = {
  type: "object",
  required: ["prompt"],
  properties: {
    prompt: {
      type: "string",
      description:
        "The message auto-sent as the operator's first turn in the opened chat, e.g. 'Explain the new memory systems layout and how I can use it?'.",
    },
    message: {
      type: "string",
      description:
        "The notification text shown in the bell. Defaults to `prompt` when omitted. Keep it short, e.g. 'Learn about the new memory systems'.",
    },
    agentId: {
      type: "string",
      description: "Which agent the chat opens with. Omit (or pass 'main') for the default agent.",
    },
    buttonLabel: {
      type: "string",
      description: "Override the button text. Default: 'Open chat'.",
    },
  },
} as const;

export function createOperatorOpenChatTool(agentId?: string, sessionKey?: string) {
  return {
    name: "operator_open_chat",
    label: "Open-chat notification",
    description:
      "Drop a one-click notification in the operator's in-app bell that opens a fresh chat (with a chosen agent, default main) and starts a given prompt. In-app only -- does NOT wait for a reply and does NOT fan out to external channels.",
    parameters: OperatorOpenChatInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const input = params as {
        prompt: string;
        message?: string;
        agentId?: string;
        buttonLabel?: string;
      };

      const { requestId } = await notifyOpenChat({
        prompt: input.prompt,
        message: input.message,
        agentId: input.agentId,
        buttonLabel: input.buttonLabel,
        source: { kind: "agent", agentId: agentId ?? "unknown", ...(sessionKey ? { sessionKey } : {}) },
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ notified: true, requestId }),
          },
        ],
      };
    },
  };
}
