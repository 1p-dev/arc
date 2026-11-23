/**
 * A text frame that arrives after the live overlay split at a delivered interruption, and belongs to the message the
 * split closed (T-50c00f0f7f3d).
 *
 * The gateway holds `assistant` and `thinking` frames for up to 150 ms (runtime/src/gateway/agent-text-coalescer.ts)
 * and flushes them ahead of other agent frames, but not ahead of `session.message` pushes. When pi drains a mid-turn
 * message right at the end of a reply, the reply's durable row and the message's sequenced row can reach the browser
 * before the reply's last held frame. The split has cleared the overlay by then; taken as live text, that frame drew the
 * finished reply again below the message.
 *
 * Pi starts each assistant message's text afresh, so a frame of the same run whose text extends what the split closed
 * is the closed message's. A frame of a new message does not, and ends the guard.
 */
export interface ClosedStreamText {
  runId: string;
  text: string;
  reasoning: string;
}

type DurableRow = { role?: string; content?: unknown };

/**
 * Only a frame whose whole text is already in a durable assistant row is dropped: the closed message's row lands
 * before its held frame, while a new message's live text is not durable yet. This also keeps a new message that
 * happens to start with the recorded text (which can be an earlier message's, when the closed one had none) drawn.
 */
export function isLateFrameOfClosedMessage(
  closed: ClosedStreamText | null,
  frame: { runId: string | undefined; lane: "text" | "reasoning"; value: string },
  durableRows: readonly DurableRow[],
): boolean {
  if (!closed || frame.runId !== closed.runId) return false;
  const closedValue = frame.lane === "text" ? closed.text : closed.reasoning;
  if (closedValue.length === 0 || !frame.value.startsWith(closedValue)) return false;
  return durableRows.some((row) => row.role === "assistant" && durableLaneText(row.content, frame.lane).includes(frame.value));
}

function durableLaneText(content: unknown, lane: "text" | "reasoning"): string {
  if (typeof content === "string") return lane === "text" ? content : "";
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type?: string; text?: unknown; thinking?: unknown }) => {
      if (lane === "text" && block?.type === "text" && typeof block.text === "string") return block.text;
      if (lane === "reasoning" && block?.type === "thinking" && typeof block.thinking === "string") return block.thinking;
      return "";
    })
    .join("\n");
}
