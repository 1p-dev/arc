/**
 * A typed system entry as a coding harness's prompt: a lock granted or timed
 * out, a timer a manager set for it, any notice the runtime delivers to a
 * session through `deliverSystemSessionInput`. An embedded agent reads such an
 * entry as `[System message]` in its own history; a harness keeps its own
 * context and reads only the prompt it is sent, so the notice is sent as plain
 * text under a tag that says whose it is: Player One's, never the operator's
 * and never its manager's.
 *
 * A live voice start is not a notice: a harness has no voice, and its turn
 * refuses one as before.
 */

import type { InputSystemEntry } from "../sessions/system-entry.js";

/** A live voice entry: the call-start prime (`mode-change`) or anything on the voice surface. */
export function isVoiceSystemEntry(entry: Pick<InputSystemEntry, "type" | "data">): boolean {
  return entry.type === "mode-change" || entry.data?.surface === "voice";
}

/** The tag a notice reaches a harness under, naming the entry's type. */
export function buildHarnessSystemNoticeMarker(type: string): string {
  return `[System notice from Player One (${type}). Not the operator, and not your manager.]`;
}

/** The harness's prompt for one or more typed entries, in order: each under its tag. */
export function buildHarnessSystemNoticeText(entries: ReadonlyArray<Pick<InputSystemEntry, "type" | "text">>): string {
  return entries.map((entry) => `${buildHarnessSystemNoticeMarker(entry.type)}\n\n${entry.text.trim()}`).join("\n\n");
}
