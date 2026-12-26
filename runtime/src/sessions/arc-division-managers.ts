import { isSessionRunQueued } from "../agents/pi-embedded-runner/queued-runs.js";
import { isEmbeddedPiRunActive } from "../agents/pi-embedded-runner/runs.js";
import { holderRunLive } from "../agents/team-chat/label-holder.js";
import { loadSessionEntry } from "../gateway/session-utils.lookup.js";

/**
 * Who a session joining a division goes under when no manager is named. A
 * division may have several managers (`arc-team.ts`): the one that leads it,
 * which a worker goes under, and its co-managers, which report to the main
 * manager above. When the lead has ended, the worker goes under a live
 * co-manager instead, and never under the dead lead; a division with no live
 * manager at all takes no one in, and the refusal says what to do.
 */

/**
 * Has the session been stopped: killed, or halted by a manager's stop, with no
 * turn going or waiting. That is what takes a lead out of the division it
 * leads. A run that failed or timed out leaves the session idle, and it wakes
 * on the next message, so it is not ended here (a label take-over reads those
 * as ended too, `holderHasEnded`, because a replacement may be wanted; a move
 * must not turn workers away from a manager that is only between runs). A
 * session with no row is gone, so it has ended.
 */
export function hasArcSessionEnded(sessionKey: string): boolean {
  const entry = loadSessionEntry(sessionKey).entry;
  if (!entry) {
    return true;
  }
  if (entry.acp) {
    return false;
  }
  const live = holderRunLive(
    { sessionKey, entry },
    {
      isRunActive: (sessionId) => isEmbeddedPiRunActive(sessionId, { orWaiting: true }),
      isRunQueued: isSessionRunQueued,
    },
  );
  return !live && (entry.abortedLastRun === true || entry.status === "killed" || typeof entry.haltedAt === "number");
}

export type DivisionManagerChoice = { ok: true; key: string } | { ok: false; error: string };

/** The lead while it lives; else the first co-manager that lives and `canTake`; else why none can. */
export function chooseDivisionManager(params: {
  team: string;
  lead: string;
  /** The name to give the lead in the refusal: its label, or its key; read only when it is refused. */
  leadName: () => string;
  /** The division's other managers, in the order to try them; read only when the lead has ended. */
  coManagers: () => readonly string[];
  isEnded: (sessionKey: string) => boolean;
  /** Whether the session may go under it: in the reach of whoever moves the session. */
  canTake: (sessionKey: string) => boolean;
}): DivisionManagerChoice {
  const { team, lead } = params;
  if (!params.isEnded(lead)) {
    return { ok: true, key: lead };
  }
  const live = params.coManagers().find((key) => key !== lead && params.canTake(key) && !params.isEnded(key));
  if (live) {
    return { ok: true, key: live };
  }
  return {
    ok: false,
    error: `${team} has no live manager: its lead ${params.leadName()} has ended, and no other manager in it is running. Add a manager to ${team} from above (a start into ${team} with role manager), or name a live manager with under. Nothing was moved.`,
  };
}
