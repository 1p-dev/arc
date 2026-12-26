/**
 * A chat's running turn, as a share member's input meets it: whether the turn takes it, by the steer gate's own answer
 * (`getEmbeddedSteerOutlook`), and the limit on how much one member may add to one turn (`sharing/budget.ts`).
 */

import { getActiveEmbeddedTurnId, getEmbeddedSteerOutlook } from "../../agents/pi-embedded-runner/runs.js";
import { recordAppendedTurnStart } from "../../agents/session-input/passive-remote-input.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { decideShareInjection } from "../budget.js";
import { SHARE_MEMBER_INPUT } from "../member-input.js";
import { readShareChatBudget, reserveShareInjectionRow } from "./budget-store.js";

/** The running turn that takes a member's input now, by the id its limit is counted under; null when none does. */
function openTurn(sessionKey: string): { runId?: string } | null {
  try {
    const { entry, canonicalKey } = loadSessionEntry(sessionKey);
    if (!entry?.sessionId) {
      return null;
    }
    const outlook = getEmbeddedSteerOutlook(entry.sessionId, {
      sessionKey: canonicalKey ?? sessionKey,
      outsideMessage: true,
      shareMember: SHARE_MEMBER_INPUT.shareMember,
    });
    return outlook?.state === "joins_running_turn" ? { runId: getActiveEmbeddedTurnId(entry.sessionId) } : null;
  } catch {
    return null;
  }
}

/** Whether this member's input would join the chat's running turn now: the gate and the limit both agree. */
export function memberJoinsRunningTurn(params: { sessionKey: string; senderKey: string; now: number }): boolean {
  const turn = openTurn(params.sessionKey);
  return (
    turn !== null &&
    decideShareInjection(readShareChatBudget(params.sessionKey), { ...turn, ...params }).verdict === "steer"
  );
}

/** Count one more input from this member into the running turn. False, and nothing counted, when it does not join. */
export async function reserveShareJoin(params: {
  sessionKey: string;
  senderKey: string;
  now: number;
}): Promise<boolean> {
  const turn = openTurn(params.sessionKey);
  return turn !== null && (await reserveShareInjectionRow({ ...params, ...turn }).catch(() => false));
}

/** A member's file note written with no turn running is the chat's latest input, as the member's words are. */
export async function recordShareNoteTurnStart(sessionKey: string): Promise<void> {
  const { storePath, entry, canonicalKey } = loadSessionEntry(sessionKey);
  if (entry?.sessionId && storePath) {
    await recordAppendedTurnStart({
      storePath,
      sessionKey: canonicalKey ?? sessionKey,
      sessionId: entry.sessionId,
      origin: SHARE_MEMBER_INPUT.messageOrigin,
    });
  }
}
