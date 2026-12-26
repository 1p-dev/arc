import { loadSessionEntry } from "../gateway/session-utils.lookup.js";
import { buildQueueSummaryLine } from "../utils/queue-helpers.js";
import { buildAnnounceIdempotencyKey, resolveQueueAnnounceId } from "./announce-idempotency.js";
import { recordPassiveSystemEntry } from "./session-input/passive-entry.js";
import type { AnnounceQueueItem } from "./subagent-announce-queue.js";

/** Tells the chat, in one line and without starting a turn, that a helper's result is no longer retried. */
export async function noteUndeliveredAnnounce(item: AnnounceQueueItem, droppedCount: number): Promise<void> {
  let helperChat: ReturnType<typeof loadSessionEntry>["entry"];
  try {
    helperChat = item.sourceSessionKey ? loadSessionEntry(item.sourceSessionKey).entry : undefined;
  } catch {
    // The line matters more than the helper's title.
  }
  const name = buildQueueSummaryLine(helperChat?.title || item.summaryLine || "unnamed", 80);
  const where = helperChat ? " Open the helper's chat to read it." : "";
  const dropped = droppedCount > 0 ? ` Earlier results dropped from the full queue: ${droppedCount}.` : "";
  await recordPassiveSystemEntry({
    sessionKey: item.sessionKey,
    type: "session-input-failed",
    severity: "warn",
    text: `The result of the helper "${name}" could not be delivered to this chat and will not be retried.${where}${dropped}`,
    data: { source: "subagent-announce", sourceSessionKey: item.sourceSessionKey, droppedCount },
    idempotencyKey: `${buildAnnounceIdempotencyKey(resolveQueueAnnounceId(item))}:undelivered`,
  });
}
