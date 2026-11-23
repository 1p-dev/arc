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

export function isLateFrameOfClosedMessage(
  closed: ClosedStreamText | null,
  frame: { runId: string | undefined; lane: "text" | "reasoning"; value: string },
): boolean {
  if (!closed || frame.runId !== closed.runId) return false;
  const closedValue = frame.lane === "text" ? closed.text : closed.reasoning;
  return closedValue.length > 0 && frame.value.startsWith(closedValue);
}
