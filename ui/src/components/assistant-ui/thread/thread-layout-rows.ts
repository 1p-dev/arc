/**
 * The thread's messages as the layout reads them (`lib/thread-layout`): what the converter and the reply's own
 * segments say about each row, nothing decided here. What a row holds is worked out once for a message and kept while
 * the message is unchanged (the converter hands the same content back for an unchanged message), so a streamed chunk
 * costs one message, not the thread.
 */
import type { ThreadAssistantMessage, ThreadMessage } from "@assistant-ui/react";
import { buildProgressEntries, progressLogEntries, type ProgressEntry } from "@/lib/progress-entries";
import type { LayoutRow } from "@/lib/thread-layout";
import { drawsOperatorBubble } from "./operator-bubble";
import { buildReplySegments, visibleReplySegments, type Segment } from "./reply-segments";

type ReplyFacts = { messageId: string; segments: Segment[]; log: ProgressEntry[] };

const factsByContent = new WeakMap<object, ReplyFacts>();

function factsOf(message: ThreadAssistantMessage): ReplyFacts {
  const content = message.content as unknown as object;
  const known = factsByContent.get(content);
  if (known && known.messageId === message.id) return known;
  const facts: ReplyFacts = {
    messageId: message.id,
    segments: buildReplySegments(message.content, { messageId: message.id, isRunning: false }),
    // The log of a settled reply: what the footer counts and the log opens to.
    log: progressLogEntries(
      buildProgressEntries(message.content as never, { isRunning: false, interrupted: false, answerComplete: true }),
    ),
  };
  factsByContent.set(content, facts);
  return facts;
}

/** The steps a reply's footer counts and its log lists, once it has settled. */
export function settledLog(message: ThreadMessage): ProgressEntry[] {
  return message.role === "assistant" ? factsOf(message).log : [];
}

/** Whether a user row is the operator's bubble with its footer, worked out once for a message as it is. */
const bubbleByMessage = new WeakMap<object, boolean>();

function drawsBubble(message: ThreadMessage): boolean {
  const known = bubbleByMessage.get(message);
  if (known !== undefined) return known;
  const value = drawsOperatorBubble(message as { content: unknown; metadata?: { custom?: Record<string, unknown> } });
  bubbleByMessage.set(message, value);
  return value;
}

export type LayoutRowOptions = {
  /** The todo calls the thread draws, one for each list (`LatestTodoCallsContext`). */
  latestTodoCallKeys: ReadonlySet<string> | null;
  /** Whether this message is the reply being produced now. */
  isRunning: boolean;
};

export function layoutRowOf(message: ThreadMessage, { latestTodoCallKeys, isRunning }: LayoutRowOptions): LayoutRow {
  const row: LayoutRow = {
    id: message.id,
    role: message.role,
    content: message.content,
    metadata: message.metadata as LayoutRow["metadata"],
    status: (message as { status?: LayoutRow["status"] }).status,
    createdAt: message.createdAt,
  };
  // A user row has the footer a chip can stand on only where it is the operator's own bubble (`operator-bubble.ts`).
  if (message.role === "user") return { ...row, hasFooter: drawsBubble(message) };
  if (message.role !== "assistant") return row;
  const facts = factsOf(message);
  return {
    ...row,
    hasBody: visibleReplySegments(facts.segments, latestTodoCallKeys).length > 0,
    stepCount: facts.log.length,
    isRunning,
  };
}
