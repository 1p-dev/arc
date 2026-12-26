// What the chat draws after a turn the instance cut short, decided on the rows
// before they are folded into the thread. A stop or a restart leaves several
// rows behind for one event, all of them true and all of them for the agent;
// the operator needs one line and, at most, the words the agent had written.
//
// Display only. The rows stay in the transcript and the agent still reads every
// one of them: the converter drops them from the thread, never from the wire.

import { isGatewayRestartAbort } from "./abort-notice";
import type { ChatContentBlock, RawChatMessage } from "./message-converter";

/** The few facts about a converted content part these checks read. */
type PartFacts = { readonly type: string; readonly text?: string; readonly result?: unknown };

/**
 * An entry of the interruption family. The runtime writes one type for every
 * way an instance takes a turn away -- a stop, a restart, a boot that gave up
 * resuming, one that found the turn too old, and the older entries with no
 * cause -- and tells them apart in the entry's data, so the type is the family.
 * The "Response interrupted" badge the next run writes for a restart is the
 * same event told from the abort side, so it belongs too; one for any other
 * reason (the operator's own stop, a timeout) does not. Several of the
 * operator's stops in a row are joined by the thread's layout, which knows
 * what is folded between them (thread-layout/repeated-stops.ts).
 */
export function isInterruptionNotice(message: RawChatMessage): boolean {
  const system = message.system;
  return system !== undefined && (system.type === "gateway-restart" || isGatewayRestartAbort(system));
}

/**
 * One interruption is written twice on purpose: the drain notes that the turn
 * was cut short as the instance stops, and the next boot writes its own entry
 * when it resumes the turn (a duplicate key never calls the model, so the two
 * cannot share one). Read together they say the same thing twice, and the first
 * is overtaken by the second. Of notices that sit next to each other the chat
 * keeps the latest.
 *
 * "Next to each other" is the order the operator sees: rows that draw nothing
 * (`rendersRow` false) do not separate them, and anything that draws does -- a
 * message, a divider, a notice of another kind. The earlier rows' sequence
 * numbers move onto the one kept, as the hidden rows' do elsewhere in the
 * converter, so the pagination floor still counts them.
 */
export function collapseInterruptionNotices(
  messages: RawChatMessage[],
  rendersRow: (message: RawChatMessage, index: number) => boolean,
): RawChatMessage[] {
  const kept: RawChatMessage[] = [];
  let droppedSeqs: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!isInterruptionNotice(message)) {
      kept.push(message);
      continue;
    }
    if (isFollowedByInterruptionNotice(messages, index, rendersRow)) {
      droppedSeqs.push(...(message.coveredSeqs ?? []), ...(message.transcriptSeqs ?? []));
      continue;
    }
    kept.push(
      droppedSeqs.length > 0
        ? { ...message, coveredSeqs: [...droppedSeqs, ...(message.coveredSeqs ?? [])] }
        : message,
    );
    droppedSeqs = [];
  }
  return kept;
}

function isFollowedByInterruptionNotice(
  messages: RawChatMessage[],
  index: number,
  rendersRow: (message: RawChatMessage, index: number) => boolean,
): boolean {
  for (let next = index + 1; next < messages.length; next++) {
    if (isInterruptionNotice(messages[next])) return true;
    if (rendersRow(messages[next], next)) return false;
  }
  return false;
}

/**
 * Whether a part of a fragment gives the reader something: words, a file or
 * an image, or a tool call that ran and has its result. Thinking does not, and
 * neither does a call the model began and the stop cut off before it ran.
 */
function isReadable(part: PartFacts): boolean {
  switch (part.type) {
    case "reasoning":
      return false;
    case "text":
      return (part.text ?? "").trim() !== "";
    case "tool-call":
      return part.result !== undefined;
    default:
      return true;
  }
}

/**
 * A failed or stopped attempt that left nothing to read -- thinking, or a tool
 * call the stop cut off -- is emptied. The "Stopped attempt" note above it says
 * "what follows is the fragment it had produced", and here nothing follows, so
 * the note and its bare footer only repeat what the interruption notice says.
 *
 * Emptied rather than removed so the rule that already covers a failed attempt
 * with no content applies to it: it folds into the answer that follows with its
 * usage kept, and where nothing follows it draws nothing. A fragment with words,
 * a finished tool call or any other content is left as it is.
 */
export function silenceUnreadableFailedFragments(
  messages: RawChatMessage[],
  partsOf: (blocks: ChatContentBlock[]) => readonly PartFacts[],
): RawChatMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || message.failedAttempt === undefined) return message;
    const blocks: ChatContentBlock[] =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : message.content;
    const parts = partsOf(blocks);
    // Nothing on screen already: the existing handling of an empty failed row.
    if (parts.length === 0 || parts.some(isReadable)) return message;
    return { ...message, content: [] };
  });
}
