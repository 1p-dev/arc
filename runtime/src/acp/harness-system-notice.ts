/**
 * A typed system entry as a coding harness's prompt: a lock granted or timed
 * out, a timer set for its session, a restart that cut its turn, any notice
 * the runtime delivers to a session through `deliverSystemSessionInput`. An
 * embedded agent reads such an entry as `[System message]` in its own
 * history; a harness keeps its own context and reads only the prompt it is
 * sent, so the notice is sent as plain text under a tag that says whose it
 * is: Player One's, never the operator's and never its manager's.
 *
 * Only an entry whose turn exists to carry work on is taken: one an embedded
 * agent would run with its tools (`resolveSystemEntryToolDisable`). A harness
 * runs with all its own tools and cannot be given a tool-free turn, so a
 * passive notice, which an embedded agent reads with no tools, is refused.
 * Live voice is refused as before: a harness has no voice. So is a share's
 * wake: what a share brings a harness chat waits for the operator's message.
 */

import { resolveSystemEntryToolDisable } from "../engram/runtime-policy.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";

type EntryShape = Pick<InputSystemEntry, "type" | "data">;

/** A live voice entry: the call-start prime (`mode-change`) or anything on the voice surface. */
function isVoiceSystemEntry(entry: EntryShape): boolean {
  return entry.type === "mode-change" || entry.data?.surface === "voice";
}

/** True when an ordinary agent would run this entry's turn with its tools, so a harness may take it. */
function harnessTakesSystemEntry(entry: EntryShape): boolean {
  return (
    resolveSystemEntryToolDisable({
      agentId: undefined,
      lane: undefined,
      inputType: entry.type,
      inputDataKind: entry.data?.kind,
      admission: undefined,
    }) !== true
  );
}

/** Why a harness's turn refuses these entries, or undefined when it takes them all. */
export function harnessSystemEntryRefusal(entries: readonly EntryShape[]): string | undefined {
  if (entries.some(isVoiceSystemEntry)) {
    return "Live voice cannot start in an ACP coding session. Open a regular agent chat and try again.";
  }
  if (entries.some((entry) => entry.type === "share-wake")) {
    return "A share starts no turn in a chat on a coding harness. What arrived is taken in with the operator's next message.";
  }
  const passive = entries.find((entry) => !harnessTakesSystemEntry(entry));
  return passive
    ? `A coding harness takes no "${passive.type}" entry: it runs every turn with all its own tools, so it takes only an entry that carries work on, such as a lock or a timer.`
    : undefined;
}

const BODY_TAG_RE = /\[([\s\p{Cf}]*System[\s\p{Cf}]+notice[\s\p{Cf}]+from[\s\p{Cf}]+Arc[\s\p{Cf}]*\([^[\]\r\n]*)\]/giu;
const BODY_OPEN_RE = /\[(?=[\s\p{Cf}]*System[\s\p{Cf}]+notice[\s\p{Cf}]+from[\s\p{Cf}]+Arc[\s\p{Cf}]*\()/giu;
const CLI_REFUSAL_RULES: ReadonlyArray<[(entry: EntryShape) => boolean, string]> = [
  [(e) => isVoiceSystemEntry(e) || e.type === "voice-request", "Live voice cannot start with"],
  [(e) => e.type === "share-wake", "A share wake cannot run on"],
  [(e) => e.type === "pre-compaction-check", "A pre-compaction check cannot run on"],
  [(e) => !harnessTakesSystemEntry(e), "A tool-free system entry cannot run on"],
];

/** Why a CLI-backed model refuses these system entries, or undefined when it takes them all. */
export function cliSystemEntryRefusal(entries: readonly EntryShape[]): string | undefined {
  const hit = CLI_REFUSAL_RULES.find(([match]) => entries.some(match));
  return hit ? `${hit[1]} a CLI-backed model. Select an API-backed model and try again.` : undefined;
}

/** The tag a notice reaches a harness under, naming the entry's type. */
export function buildHarnessSystemNoticeMarker(type: string): string {
  return `[System notice from Arc (${type}). Not the operator, and not your manager.]`;
}

/** The harness's prompt for one or more typed entries, in order: each under its tag. */
export function buildHarnessSystemNoticeText(entries: ReadonlyArray<Pick<InputSystemEntry, "type" | "text">>): string {
  const clean = (text: string) => text.trim().replace(BODY_TAG_RE, "($1)").replace(BODY_OPEN_RE, "(");
  return entries.map((e) => `${buildHarnessSystemNoticeMarker(e.type)}\n\n${clean(e.text)}`).join("\n\n");
}
