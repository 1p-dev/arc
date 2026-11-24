/**
 * Whether everything the live overlay holds is already in durable rows (T-50c00f0f7f3d).
 *
 * The rule is the one the chat's merge uses to drop an overlay it can fold into the turn's card (useChatSync.ts,
 * "merge:dedup"): the text and the reasoning are contained in the assistant rows, and each tool call, and each
 * finished tool's result, has its row. A delivered message the page did not tag as a steer splits the overlay only
 * when this holds, so the split never takes away anything the transcript does not already show.
 */
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";

export interface LiveOverlay {
  text: string;
  reasoning: string;
  tools: ReadonlyArray<{ toolCallId: string; done: boolean }>;
}

type DurableRow = Pick<RawChatMessage, "role" | "content" | "toolCallId">;

export function isOverlayEmpty(overlay: LiveOverlay): boolean {
  return !overlay.text && !overlay.reasoning && overlay.tools.length === 0;
}

export function isOverlayDurable(overlay: LiveOverlay, rows: readonly DurableRow[]): boolean {
  let text = "";
  let reasoning = "";
  const calls = new Set<string>();
  const results = new Set<string>();
  for (const row of rows) {
    if (row.role === "toolResult" && row.toolCallId) results.add(row.toolCallId);
    const blocks: ChatContentBlock[] = typeof row.content === "string"
      ? [{ type: "text", text: row.content }]
      : Array.isArray(row.content) ? row.content : [];
    for (const block of blocks) {
      if (row.role === "assistant" && block.type === "text" && block.text) text += block.text;
      if (row.role === "assistant" && block.type === "thinking" && block.thinking) reasoning += block.thinking;
      if ((block.type === "tool_use" || block.type === "toolCall") && block.id) calls.add(block.id);
      if (block.type === "tool_result" && block.tool_use_id) results.add(block.tool_use_id);
    }
  }
  return (
    (!overlay.text || text.includes(overlay.text)) &&
    (!overlay.reasoning || reasoning.includes(overlay.reasoning)) &&
    overlay.tools.every((tool) => calls.has(tool.toolCallId) && (!tool.done || results.has(tool.toolCallId)))
  );
}
