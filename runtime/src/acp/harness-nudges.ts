/**
 * Arc's memory nudges for coding harnesses, step B of the memory-nudge plan (Websites `arc/work/memory-nudge/plan.md`,
 * Frank's yes of 28 Nov 2026): a coder handed a new job on a session that already holds work searches memory about a
 * third of the time, against 97% when fresh, and skill text alone changed nothing. Two rules, both fixed text with no
 * sender's words in it, both on the tail of what they ride, so no cached prefix changes:
 *
 * - R0: a brief from the harness's lead that starts a turn on a session with history ends with one line, under Arc's
 *   own notice tag (`buildHarnessSystemNoticeMarker`), so it never reads as the lead's or the operator's
 *   (`harness-input-text.ts`). A message steered into a running turn is a follow-up and gets none.
 * - R3: the lead's `teammate` send that would start a turn on a harness carrying more than about 200k tokens is told
 *   to consider a fresh coder (`agents/team-chat/harness-delivery.ts`). Advice only: the send goes as it would.
 *
 * Each fires with `evt=harness-nudge rule=<R0|R3>` in the log, never the message. Kept small and in one place so the
 * central nudge engine (the plan's step C) can take them over.
 */

import type { HarnessContextFill } from "../config/sessions/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { buildHarnessSystemNoticeMarker } from "./harness-system-notice.js";

const log = createSubsystemLogger("harness-nudge");

/** R0's notice type, in its tag. */
export const HARNESS_NEW_BRIEF_NOTICE = "new-brief";

/** R0's line, as the harness reads it at the end of its lead's brief. */
export const HARNESS_NEW_BRIEF_TEXT = `${buildHarnessSystemNoticeMarker(HARNESS_NEW_BRIEF_NOTICE)} New brief: treat it as a fresh start. Search memory (the spaces your lead named, and the repo's) before you open any code.`;

/** Above this many tokens in its context, a harness is worth a fresh one for new work (R3; the analysis's figure). */
export const HARNESS_REUSE_WARN_TOKENS = 200_000;

/** Whether a session has history: an earlier turn of Arc's ended on it (`context-fill.ts`). */
function hasHistory(fill: HarnessContextFill | undefined): boolean {
  return (fill?.turns ?? 0) > 0;
}

/**
 * R0: the brief with Arc's new-brief line at its end, when it is the lead's, starts a turn, and the session has history;
 * the brief as it came otherwise.
 */
export function withHarnessNewBriefLine(
  text: string,
  params: { fromLead: boolean; startsTurn: boolean; fill: HarnessContextFill | undefined; sessionKey: string },
): string {
  if (!params.fromLead || !params.startsTurn || !hasHistory(params.fill)) {
    return text;
  }
  log.info(
    `evt=harness-nudge rule=R0 session=${params.sessionKey} turns=${params.fill?.turns ?? 0} used=${params.fill?.used ?? "unknown"}`,
  );
  return `${text}\n\n${HARNESS_NEW_BRIEF_TEXT}`;
}

/** R3's advice for the lead, in tokens rounded to thousands. */
export function harnessReuseAdviceText(used: number): string {
  return `This coder carries ${Math.round(used / 1000)}k. A new piece of work does better on a fresh coder; a follow-up on this coder's own work still goes to this coder.`;
}

/**
 * R3: the advice for a lead whose send starts a turn on a harness carrying more than `HARNESS_REUSE_WARN_TOKENS`, or
 * undefined. Advice only: the caller sends either way.
 */
export function harnessReuseAdvice(params: {
  fromLead: boolean;
  startsTurn: boolean;
  fill: HarnessContextFill | undefined;
  sessionKey: string;
}): string | undefined {
  const used = params.fill?.used;
  if (!params.fromLead || !params.startsTurn || used === undefined || used <= HARNESS_REUSE_WARN_TOKENS) {
    return undefined;
  }
  log.info(
    `evt=harness-nudge rule=R3 session=${params.sessionKey} used=${used} size=${params.fill?.size ?? "unknown"}`,
  );
  return harnessReuseAdviceText(used);
}
