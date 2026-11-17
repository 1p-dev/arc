import { isSessionRunQueued } from "../agents/pi-embedded-runner/queued-runs.js";
import { isEmbeddedPiRunActive } from "../agents/pi-embedded-runner/runs.js";
import { holderHasEnded, holderRunLive } from "../agents/team-chat/label-holder.js";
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
 * Has the session ended: stopped, failed, timed out or halted, with no turn
 * going or waiting. The rule a take-over of its label reads (`holderHasEnded`),
 * not a finished turn: an idle session still holds its place and wakes when
 * messaged. A session with no row is gone, so it has ended.
 */
export function hasArcSessionEnded(sessionKey: string): boolean {
  const entry = loadSessionEntry(sessionKey).entry;
  if (!entry) {
    return true;
  }
  const live = holderRunLive(
    { sessionKey, entry },
    { isRunActive: isEmbeddedPiRunActive, isRunQueued: isSessionRunQueued },
  );
  return holderHasEnded(entry, live);
}

export type DivisionManagerChoice = { ok: true; key: string } | { ok: false; error: string };

/** The lead while it lives; else the first co-manager that lives and `canTake`; else why none can. */
export function chooseDivisionManager(params: {
  team: string;
  lead: string;
  /** The name to give the lead in the refusal: its label, or its key. */
  leadName: string;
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
    error: `${team} has no live manager: its lead ${params.leadName} has ended, and no other manager in it is running. Add a manager to ${team} from above (a start into ${team} with role manager), or name a live manager with under. Nothing was moved.`,
  };
}
