// What the chat draws after a turn the instance cut short, decided on the rows
// before they are folded into the thread. A stop or a restart leaves several
// rows behind for one event, all of them true and all of them for the agent;
// the operator needs one line and, at most, the words the agent had written.
//
// Display only. The rows stay in the transcript and the agent still reads every
// one of them: the converter drops them from the thread, never from the wire.

import { isGatewayRestartAbort } from "./abort-notice";
import {
  parseTerminalModelFailure,
  type ModelFailureAttempt,
  type TerminalModelFailurePresentation,
} from "./llm-error-classifier";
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
 * The last attempt when a draining gateway refused it, matching
 * `drainRefusalOf` in `runtime/src/agents/model-fallback-failure.ts`.
 */
function drainRefusalOf(failure: TerminalModelFailurePresentation): ModelFailureAttempt | undefined {
  const last = failure.attempts[failure.attempts.length - 1];
  return last?.reason === "gateway_restarting" ? last : undefined;
}

type InterruptionNoticeKind = "other" | "passive" | "action-recovery" | "action-refusal";

/**
 * Classifies an interruption notice by the structured fields it carries, never
 * by its words, matching the branch precedence in `SystemNoticeCard`
 * (`cards.tsx`):
 * - `action-recovery`: boot recovery stopped or failed (`resumeFailed`,
 *   `recoveryStopped`, `resumeExpired`), so the person has to press Retry or
 *   send a message to continue. Overtakes earlier passive notices of the same
 *   interruption, and is never hidden by a later notice.
 * - `action-refusal`: a draining gateway refused a turn (`modelFailure`) and
 *   cannot promise to answer it on its own (`nothingRan: false`,
 *   `messageHeld: false`, or `messageHeld` absent). Never hidden by a later
 *   notice, and does not overtake earlier passive notices, so passive notices
 *   on either side fold on their own.
 * - `passive`: asks nothing of the person (stop/restart/boot/orphan/reset
 *   notices, restart abort badges, and a drain refusal with
 *   `nothingRan !== false && messageHeld === true`). Folds into the latest
 *   overtaking notice as today.
 */
function classifyInterruptionNotice(message: RawChatMessage): InterruptionNoticeKind {
  const system = message.system;
  if (system === undefined) {
    return "other";
  }
  if (isGatewayRestartAbort(system)) {
    return "passive";
  }
  if (system.type !== "gateway-restart") {
    return "other";
  }
  const data = system.data;
  if (data?.resumeFailed === true) {
    return "action-recovery";
  }
  const failure = parseTerminalModelFailure(data?.modelFailure);
  if (failure) {
    const refusal = drainRefusalOf(failure);
    return refusal !== undefined && refusal.nothingRan !== false && refusal.messageHeld === true
      ? "passive"
      : "action-refusal";
  }
  if (data?.recoveryStopped === true || data?.resumeExpired === true) {
    return "action-recovery";
  }
  return "passive";
}

/**
 * Whether an interruption notice asks the person to do something and must stay
 * visible even when another restart notice follows directly after it.
 */
export function interruptionNoticeAsksOperatorToAct(message: RawChatMessage): boolean {
  const kind = classifyInterruptionNotice(message);
  return kind === "action-recovery" || kind === "action-refusal";
}

function overtakesInterruptionNotice(kind: InterruptionNoticeKind): boolean {
  return kind === "passive" || kind === "action-recovery";
}

/**
 * One interruption is written twice on purpose: the drain notes that the turn
 * was cut short as the instance stops, and the next boot writes its own entry
 * when it resumes the turn (a duplicate key never calls the model, so the two
 * cannot share one). Read together they say the same thing twice, and the first
 * is overtaken by the second. Of passive notices that sit next to each other
 * the chat keeps the latest; a card that asks the person to do something is
 * never hidden by a later notice.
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
    const kind = classifyInterruptionNotice(message);
    if (kind === "passive" && isFollowedByOvertakingInterruptionNotice(messages, index, rendersRow)) {
      droppedSeqs.push(...(message.coveredSeqs ?? []), ...(message.transcriptSeqs ?? []));
      continue;
    }
    if (overtakesInterruptionNotice(kind) && droppedSeqs.length > 0) {
      kept.push({ ...message, coveredSeqs: [...droppedSeqs, ...(message.coveredSeqs ?? [])] });
      droppedSeqs = [];
      continue;
    }
    kept.push(message);
  }
  return kept;
}

function isFollowedByOvertakingInterruptionNotice(
  messages: RawChatMessage[],
  index: number,
  rendersRow: (message: RawChatMessage, index: number) => boolean,
): boolean {
  for (let next = index + 1; next < messages.length; next++) {
    if (overtakesInterruptionNotice(classifyInterruptionNotice(messages[next]))) {
      return true;
    }
    if (rendersRow(messages[next], next)) {
      return false;
    }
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
