/**
 * The reply `chat.send` writes into the transcript for a turn that wrote none of its own (`server-methods/chat.ts`):
 * a command's final text, or, for an ACP harness's turn, the text it streamed as blocks (`dispatch-acp.ts`) and any
 * final after them. A harness's turn reaches `chat.send` through the reply dispatcher, which has no transcript writer
 * (the `agent` RPC's ACP branch has one, `commands/acp-turn-transcript.ts`); before this a chat a person or a harness
 * sent with `chat.send` showed the harness's answer live and lost it on the next history read (live check, 21 Nov 2026).
 */

import type { ReplyPayload } from "../../auto-reply/types.js";

export type DeliveredChatReply = { payload: ReplyPayload; kind: "block" | "final" };

export function chatSendReplyText(replies: readonly DeliveredChatReply[], params: { acpTurn: boolean }): string {
  const text = (kind: "block" | "final") =>
    replies
      .filter((entry) => entry.kind === kind)
      .map((entry) => entry.payload.text?.trim() ?? "")
      .filter(Boolean);
  const finals = text("final").join("\n\n");
  if (!params.acpTurn) {
    return finals.trim();
  }
  // Blocks are one reply's pieces, joined as `dispatch-acp.ts` accumulates them.
  return [text("block").join("\n"), finals].filter(Boolean).join("\n\n").trim();
}

/** Whether the written reply is Arc's sentence on a refused message and nothing else, so its row is marked as one. */
export function chatReplyIsHarnessRefusal(replies: readonly DeliveredChatReply[]): boolean {
  const said = replies.filter((entry) => Boolean(entry.payload.text?.trim()));
  return said.length > 0 && said.every((entry) => entry.payload.isHarnessRefusal === true);
}

/**
 * Whether the reply is a harness turn's own: the text it streamed as blocks. A command typed in a harness chat answers
 * with a final alone, from Arc's command layer, and names no model; the harness's turn names the one it ran on.
 */
export function chatSendReplyIsHarnessTurn(
  replies: readonly DeliveredChatReply[],
  params: { acpTurn: boolean },
): boolean {
  return params.acpTurn && replies.some((entry) => entry.kind === "block" && Boolean(entry.payload.text?.trim()));
}
