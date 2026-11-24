/**
 * A text frame that arrives after the live overlay split at a delivered interruption, and belongs to the message the
 * split closed (T-50c00f0f7f3d).
 *
 * The gateway holds `assistant` and `thinking` frames for up to 150 ms (runtime/src/gateway/agent-text-coalescer.ts).
 * Until #194 it flushed them ahead of other agent frames but not ahead of `session.message` pushes, so when pi drained
 * a mid-turn message right at the end of a reply, the reply's durable row and the message's sequenced row could reach
 * the browser before the reply's last held frame. The split had cleared the overlay by then; taken as live text, that
 * frame drew the finished reply again below the message. #194 flushes first; this stays as the page's own guard, since
 * the page cannot see which order a gateway sent.
 */
import type { RawChatMessage } from "@/lib/message-converter";

type Lane = "text" | "reasoning";

export interface ClosedStreamText {
  runId: string;
  /** What the overlay held when it split. */
  overlay: Record<Lane, string>;
  /** The closed message's durable text: the last assistant row before the interruption. */
  durable: Record<Lane, string>;
}

type DurableRow = Pick<RawChatMessage, "role" | "content">;

/**
 * Records what the split closed. `rowsBeforeInterruption` ends just before the interruption's row; the closed
 * message's row is the last assistant row in it, found once here so each later frame is a string compare.
 */
export function closeStreamText(
  runId: string,
  overlay: Record<Lane, string>,
  rowsBeforeInterruption: readonly DurableRow[],
): ClosedStreamText {
  let row: DurableRow | undefined;
  for (let i = rowsBeforeInterruption.length - 1; i >= 0 && !row; i -= 1) {
    if (rowsBeforeInterruption[i].role === "assistant") row = rowsBeforeInterruption[i];
  }
  return {
    runId,
    overlay,
    durable: { text: durableLaneText(row?.content, "text"), reasoning: durableLaneText(row?.content, "reasoning") },
  };
}

/**
 * A frame is the closed message's when it is of the same run, extends what the overlay held, and is no more than the
 * closed message's durable text. Pi starts each message's text afresh, so a new message's frame fails one of the two
 * as soon as it differs from the closed reply, and is drawn. A new message that repeats the closed reply word for
 * word is held back only until it says something the closed one did not, or until its own row lands.
 */
export function isLateFrameOfClosedMessage(
  closed: ClosedStreamText | null,
  frame: { runId: string | undefined; lane: Lane; value: string },
): boolean {
  if (!closed || frame.runId !== closed.runId) return false;
  const overlay = closed.overlay[frame.lane];
  if (overlay.length === 0 || !frame.value.startsWith(overlay)) return false;
  return closed.durable[frame.lane].startsWith(frame.value);
}

export function durableLaneText(content: unknown, lane: Lane): string {
  if (typeof content === "string") return lane === "text" ? content : "";
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type?: string; text?: unknown; thinking?: unknown }) => {
      if (lane === "text" && block?.type === "text" && typeof block.text === "string") return block.text;
      if (lane === "reasoning" && block?.type === "thinking" && typeof block.thinking === "string") return block.thinking;
      return "";
    })
    .join("");
}
