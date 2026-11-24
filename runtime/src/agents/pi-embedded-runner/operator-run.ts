import type { InputProvenance } from "../../sessions/input-provenance.js";
import { isInsideOrigin, type TurnOrigin } from "../../sessions/message-origin.js";
import { isOperatorMessage } from "../../sessions/message-speaker.js";
import type { TeamChatRunContext } from "../../sessions/team-chat.js";

/** What a run knows about the message that starts it. */
export type OperatorRunFacts = {
  trigger?: string;
  inputProvenance?: InputProvenance;
  teamChat?: TeamChatRunContext;
  inputSystemEntry?: unknown;
  inputSystemEntries?: readonly unknown[];
  compactOnly?: unknown;
};

/**
 * Pure. Whether the operator's own message starts this run, so it goes first
 * in its chat's lane and in the turn limit's queue, behind only the operator's
 * messages already waiting (one turn limit, #224b).
 *
 * Two existing tests must agree: who wrote the message (`isOperatorMessage`,
 * the speaker every reader of a chat names) and the inside rule on the turn's
 * origin. Either alone is too wide: a contact's plain message on a channel
 * reads as "User" to the speaker test, and a teammate's message in a chain
 * the operator started carries the operator's origin. Only a turn a message
 * starts counts: never the runtime's own entry (whose origin continues the
 * session's last turn), a heartbeat, a scheduled run or a compaction.
 */
export function isOperatorRun(run: OperatorRunFacts, turn: TurnOrigin): boolean {
  if (run.trigger !== "user" || run.compactOnly !== undefined) {
    return false;
  }
  if (run.inputSystemEntry !== undefined || (run.inputSystemEntries?.length ?? 0) > 0) {
    return false;
  }
  const row = { role: "user", provenance: run.inputProvenance, teamChat: run.teamChat?.record };
  // The inside rule on main is `isInsideOrigin`. #208 (arc/T-inside-rule) brings
  // `turnIsInside(turn)`, which also refuses an unreadable store and a door's
  // default: whichever of #208 and this lands second switches this to it.
  return isOperatorMessage(row) && isInsideOrigin(turn.origin);
}
