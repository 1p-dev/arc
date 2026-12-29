/**
 * Draws a reply the transcript does not hold in full into the rows it does hold: the live reply while it runs, and a
 * stopped one until its words are saved (lib/stopped-replies.ts).
 */
import { chatDebug } from "@/lib/chat-debug";
import { isExecResumeEntry, type ChatContentBlock, type RawChatMessage } from "@/lib/message-converter";

/**
 * Merge server messages with the in-progress streaming message.
 *
 * Key insight: the runtime stores each API turn as a separate assistant
 * message, so mid-run the server already has earlier turns. The streaming
 * overlay contains the *current* turn's text + tools. Rather than appending
 * the overlay as a separate message (which creates duplicate bubbles), we
 * merge its content blocks into the last server assistant message. This
 * produces one cohesive assistant message with all turns' content.
 */
export function mergeLiveReply(
  timelineServer: RawChatMessage[],
  streamingMessage: RawChatMessage | null,
  { live = true }: { live?: boolean } = {},
): RawChatMessage[] {
  if (!streamingMessage) {
    chatDebug.log("state", "merge:no-overlay", undefined,
      `server=${timelineServer.length}`);
    return timelineServer;
  }

  // Extract info from streaming overlay
  const streamBlocks: ChatContentBlock[] = Array.isArray(streamingMessage.content)
    ? streamingMessage.content as ChatContentBlock[]
    : [];
  const streamText = streamBlocks
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text)
    .join("");
  const streamToolUseBlocks = streamBlocks.filter((b) => b.type === "tool_use");
  const streamToolResultBlocks = streamBlocks.filter((b) => b.type === "tool_result");
  // Streamed reasoning is content too: before the first token of the answer
  // it is the only thing the progress line has to say.
  const streamThinking = streamBlocks
    .filter((b) => b.type === "thinking" && b.thinking)
    .map((b) => b.thinking)
    .join("");

  // If the overlay is empty (no text, no tools, no reasoning), skip it entirely
  if (!streamText && streamToolUseBlocks.length === 0 && !streamThinking) {
    chatDebug.log("state", "merge:empty-overlay", undefined,
      `server=${timelineServer.length} (overlay empty)`);
    return timelineServer;
  }

  // Find the last assistant message in server history (may not be the very
  // last message -- tool_result messages with role=user can follow it).
  // BUT: only merge if the assistant message belongs to the *current* turn.
  // If a real user message (not tool_result) or a system boundary follows
  // it, the assistant is from a previous visual group and we must append the
  // overlay as a new message. The system case matters during model fallback:
  // merging the new model's live text into the assistant above the
  // "Switched model" divider makes that text jump to a new card when its
  // durable row lands.
  let lastAssistantIdx = -1;
  let lastBoundaryIdx = -1;
  for (let i = timelineServer.length - 1; i >= 0; i--) {
    if (lastAssistantIdx < 0 && timelineServer[i].role === "assistant") {
      lastAssistantIdx = i;
    }
    // The runtime's exec-event entry resumes the reply after a yielded
    // command: the live text that follows it belongs to the same card.
    if (isExecResumeEntry(timelineServer[i])) continue;
    if (lastBoundaryIdx < 0 && timelineServer[i].role === "system") {
      lastBoundaryIdx = i;
    }
    if (lastBoundaryIdx < 0 && timelineServer[i].role === "user") {
      const content = timelineServer[i].content;
      const contentBlocks: ChatContentBlock[] = Array.isArray(content)
        ? content as ChatContentBlock[]
        : [];
      const isToolResult = Array.isArray(content) &&
        contentBlocks.length > 0 &&
        contentBlocks.every((block) => block.type === "tool_result");
      if (!isToolResult) lastBoundaryIdx = i;
    }
  }

  // Only merge if the last assistant is from the current visual group.
  const canMerge = lastAssistantIdx >= 0 && lastAssistantIdx > lastBoundaryIdx;
  const last = canMerge ? timelineServer[lastAssistantIdx] : null;

  // If we found a current-turn assistant message, merge the overlay into it.
  if (last) {
    const lastBlocks: ChatContentBlock[] = typeof last.content === "string"
      ? [{ type: "text", text: last.content }]
      : Array.isArray(last.content)
        ? last.content as ChatContentBlock[]
        : [];
    // Collect text from ALL server assistant messages (merged later by
    // convertToThreadMessages) to properly dedup the overlay.
    let allAssistantText = "";
    let allAssistantThinking = "";
    const allToolCallIds = new Set<string>();
    const allToolResultIds = new Set<string>();
    for (const msg of timelineServer) {
      if (msg.role === "toolResult" && msg.toolCallId) {
        allToolResultIds.add(msg.toolCallId);
      }
      const blocks: ChatContentBlock[] = typeof msg.content === "string"
        ? [{ type: "text", text: msg.content }]
        : Array.isArray(msg.content)
          ? msg.content as ChatContentBlock[]
          : [];
      for (const b of blocks) {
        if (msg.role === "assistant" && b.type === "text" && b.text) {
          allAssistantText += b.text;
        }
        if (msg.role === "assistant" && b.type === "thinking" && b.thinking) {
          allAssistantThinking += b.thinking;
        }
        if ((b.type === "tool_use" || b.type === "toolCall") && b.id) {
          allToolCallIds.add(b.id);
        }
        if (b.type === "tool_result" && b.tool_use_id) {
          allToolResultIds.add(b.tool_use_id);
        }
      }
    }

    // A durable tool call and its durable result arrive as separate rows.
    // Keep the completed live result until the result row itself is present;
    // seeing only the call does not mean the whole overlay is contained.
    const textContained = !streamText || (allAssistantText && allAssistantText.includes(streamText));
    const thinkingContained =
      !streamThinking || (allAssistantThinking && allAssistantThinking.includes(streamThinking));
    const toolCallsContained = streamToolUseBlocks.every(
      (b) => b.id && allToolCallIds.has(b.id),
    );
    const toolResultsContained = streamToolResultBlocks.every(
      (b) => b.tool_use_id && allToolResultIds.has(b.tool_use_id),
    );
    if (textContained && thinkingContained && toolCallsContained && toolResultsContained) {
      chatDebug.log("state", "merge:dedup", undefined,
        `server=${timelineServer.length} (overlay fully contained)`);
      return timelineServer;
    }

    // Merge: append only NEW blocks from the overlay that aren't already
    // in the server message (dedup by tool_use id, skip text if contained).
    const newBlocks: ChatContentBlock[] = [];
    for (const block of streamBlocks) {
      if (block.type === "tool_use" && block.id && allToolCallIds.has(block.id)) {
        continue; // tool already in server
      }
      if (block.type === "tool_result") {
        const refId = block.tool_use_id;
        if (refId && allToolResultIds.has(refId)) continue;
      }
      if (block.type === "text") {
        if (block.text && allAssistantText && allAssistantText.includes(block.text)) continue;
      }
      if (block.type === "thinking") {
        if (block.thinking && allAssistantThinking && allAssistantThinking.includes(block.thinking)) continue;
      }
      newBlocks.push(block);
    }

    if (newBlocks.length === 0) {
      chatDebug.log("state", "merge:dedup-blocks", undefined,
        `server=${timelineServer.length} (all overlay blocks already in server)`);
      return timelineServer;
    }
    // The overlay is a further message of the same reply: the card draws
    // a rule where it joins, the same place the durable row will join.
    if (lastBlocks.length > 0) newBlocks[0] = { ...newBlocks[0], messageStart: true };

    const merged: RawChatMessage = {
      ...last,
      content: [...lastBlocks, ...newBlocks],
      createdAt: streamingMessage.createdAt ?? last.createdAt,
      // The overlay is this card's tail now; a dedup later drops the flag
      // with the overlay, and the card reads as durable again. A stopped
      // reply's words are nobody's tail.
      liveTail: live ? true : undefined,
    };

    chatDebug.log("state", "merge:into-last", undefined,
      `server=${timelineServer.length} +${newBlocks.length} blocks (text=${streamText.length} tools=${streamToolUseBlocks.length})`);
    return [
      ...timelineServer.slice(0, lastAssistantIdx),
      merged,
      ...timelineServer.slice(lastAssistantIdx + 1),
    ];
  }

  // No server assistant message to merge into -- append as new message
  chatDebug.log("state", "merge:append-overlay", undefined,
    `server=${timelineServer.length} +overlay(text=${streamText.length} tools=${streamToolUseBlocks.length})`);
  return [...timelineServer, streamingMessage];
}
