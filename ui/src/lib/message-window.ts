// The end-anchored window the chat feeds into the runtime: only the last N
// transcript rows are converted and rendered, so a thread with thousands of
// messages does not choke the DOM.

import type { RawChatMessage } from "@/lib/message-converter";

/** Rows fed into the runtime on first open. */
export const INITIAL_WINDOW = 50;
/** How much "load older" reveals at a time. */
export const WINDOW_STEP = 50;

/**
 * True for a row that one visible assistant card absorbs rather than starting a
 * card of its own: the reply's own model turns, and the tool results paired onto
 * them (both transcript shapes -- Player One's `toolResult` role and the Anthropic
 * user row whose content is nothing but tool results).
 */
function continuesAssistantCard(message: RawChatMessage): boolean {
  if (message.role === "assistant" || message.role === "toolResult") return true;
  if (message.role !== "user" || !Array.isArray(message.content)) return false;
  return message.content.length > 0 && message.content.every((block) => block.type === "tool_result");
}

/**
 * The last `windowSize` rows, snapped back to a card boundary.
 *
 * The window is a window over CARDS, not over rows. One reply can be dozens of
 * rows -- a browser-driving run writes an assistant turn and a tool result for
 * every step -- and they all render as a single card whose React identity is the
 * FIRST transcript seq it holds (`stableMessageId` in `message-converter.ts`).
 * A raw slice puts the window's left edge inside such a reply, so every new step
 * pushed the edge along and changed that anchor: assistant-ui unmounted the card
 * and mounted another one, every settled screenshot in it reloaded and replayed
 * its fade, and the rows that fell out took their pictures with them (operator,
 * 2026-09-17: "a lot of remounting when seeing images in the chat stream").
 *
 * Snapping the start back to the head of the run it lands in keeps the anchor
 * fixed and keeps the reply whole. The extension is bounded by the length of one
 * assistant run, which is the card the reader is looking at anyway.
 */
export function sliceTailWindow(
  messages: RawChatMessage[],
  windowSize: number,
): RawChatMessage[] {
  if (messages.length <= windowSize) return messages;
  let start = messages.length - windowSize;
  while (
    start > 0 &&
    continuesAssistantCard(messages[start]) &&
    continuesAssistantCard(messages[start - 1])
  ) {
    start -= 1;
  }
  return start === 0 ? messages : messages.slice(start);
}
