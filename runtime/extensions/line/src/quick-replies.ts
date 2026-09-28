import type { messagingApi } from "@line/bot-sdk";

type QuickReply = messagingApi.QuickReply;
type QuickReplyItem = messagingApi.QuickReplyItem;

// Its own module rather than part of `send.ts`, which loads the LINE SDK client: core's
// plugin runtime offers this builder synchronously (`runtime.channel.line`) and sits on
// the gateway's eager import graph, where the SDK is not needed until something is sent.
export function createQuickReplyItems(labels: string[]): QuickReply {
  const items: QuickReplyItem[] = labels.slice(0, 13).map((label) => ({
    type: "action",
    action: {
      type: "message",
      label: label.slice(0, 20),
      text: label,
    },
  }));
  return { items };
}
