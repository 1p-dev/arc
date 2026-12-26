/**
 * A session's turn that is on its way, though no run of it is registered yet.
 *
 * A turn the input queue hands over passes three places before its run is registered, and each keeps its own record:
 * its preparation (`handed-over-turns.ts`), a command lane (`queued-runs.ts`) and the wait for one of the
 * installation's turn places (`process/turn-budget.ts`), which lasts minutes when all are taken. A stop that asked about
 * the lanes alone read such a session as finished, cut nothing, and the turn ran.
 *
 * A turn that was cut is not on its way while it waits in a lane or for its place until it can end: its stopped
 * session's position can pass on then (`team-chat/label-takeover.ts`). Cut before that, it counts until it waits there
 * or has ended, since its preparation still writes the session's row.
 */
import { isRunWaitingForTurnPlace, isSessionWaitingForTurnPlace } from "../../process/turn-budget.js";
import { hasHandedOverTurn } from "./handed-over-turns.js";
import { hasUncutRunQueued, readQueuedRun } from "./queued-runs.js";

/** Does the run wait in a lane or for a turn place now? */
const runWaits = (runId: string) => readQueuedRun(runId) !== undefined || isRunWaitingForTurnPlace(runId);

/** Is a turn of this session on its way to its start, wherever it is? A cut one that only waits to end is not. */
export function isSessionTurnComing(session: { sessionKey: string; sessionId?: string }): boolean {
  return (
    hasUncutRunQueued(session) ||
    isSessionWaitingForTurnPlace(session.sessionKey) ||
    hasHandedOverTurn(session.sessionKey, runWaits)
  );
}
