/**
 * A run's turn context for the accounts it may use (`sessions/turn-use-context.ts`), read from the same facts and the
 * same origin read the run holds (`readTurnOrigin`, marked by `withSessionPassOnMark`), so a caller that chooses
 * accounts before the run starts (the fallback walk) and the run itself judge the turn alike.
 */

import type { TurnOrigin } from "../sessions/message-origin.js";
import {
  isPersonsInsideMessage,
  isUnattendedTurn,
  type TurnEntryFacts,
  type TurnUseContext,
  turnUseContext,
} from "../sessions/turn-use-context.js";
import { type OperatorRunFacts, isOperatorRun } from "./pi-embedded-runner/operator-run.js";
import { resolveTurnPoolIdOfSession } from "./routing/session-pool-scope.js";
import { withSessionPassOnMark } from "./tools/policy/inside-session.js";
import { readTurnOrigin, type TurnOriginRun } from "./turn-origin.js";

/** Pure. What a run's door holds of the entry that starts its turn. */
export function turnEntryFactsOfRun(run: TurnOriginRun): TurnEntryFacts {
  const systemEntries = [run.inputSystemEntry, ...(run.inputSystemEntries ?? [])].filter(
    (entry) => entry !== undefined && entry !== null,
  );
  return {
    ...(run.inputProvenance ? { inputProvenance: run.inputProvenance } : {}),
    ...(systemEntries.length > 0 ? { systemEntries } : {}),
    ...(run.trigger ? { trigger: run.trigger } : {}),
  };
}

/**
 * Pure. Whether the run is the owner's own turn in a chat another instance opened: started by the message they typed
 * there, which the owner's door stamped (`owner-turn`, `session-owner-authority.ts`). No other owner authority counts,
 * and neither does a turn the runtime starts beside that message. Such a run takes no other message mid-turn
 * (`resolveRunSteeringClosure`).
 */
export function isHostedOwnerTurnOfRun(run: TurnOriginRun, origin: TurnOrigin): boolean {
  const entry = turnEntryFactsOfRun(run);
  return (
    run.ownerAuthoritySource === "owner-turn" &&
    isPersonsInsideMessage(origin, entry) &&
    !origin.passedOn &&
    !isUnattendedTurn(origin, entry)
  );
}

/**
 * The turn's context with the pool it pays from: the one the caller resolved, else the session's own, else none. For a
 * door that builds the context itself (a harness turn's, the ACP dispatch's) and still holds the session.
 */
export function withTurnPool(
  context: TurnUseContext,
  sessionKey: string | undefined,
  resolvedPoolId?: string,
): TurnUseContext {
  const poolId = resolvedPoolId?.trim().toLowerCase() || resolveTurnPoolIdOfSession({ sessionKey });
  return poolId ? { ...context, poolId } : context;
}

/**
 * The context of the turn a run is about to run, read as the run reads its origin, with the pool it pays from
 * (`TurnUseContext.poolId`): `poolId` when the caller resolved the run's pool already (the one its chat dispatch uses),
 * else read from the session as its chat resolves it. A run with no session names no pool.
 */
export function readTurnUseContextOfRun(run: TurnOriginRun & { poolId?: string }): TurnUseContext {
  return withTurnPool(
    turnUseContext(withSessionPassOnMark(readTurnOrigin(run), run.sessionKey), turnEntryFactsOfRun(run)),
    run.sessionKey,
    run.poolId,
  );
}

/** Whether the owner's own message starts the run, judged as the run judges it (`isOperatorRun`). */
export function runAnswersOwnersMessage(run: TurnOriginRun & OperatorRunFacts): boolean {
  return isOperatorRun(run, withSessionPassOnMark(readTurnOrigin(run), run.sessionKey));
}

/**
 * The context of the turn a session last ran, for work done after that turn on its behalf (its chat's title, T-1207):
 * the origin the runtime's own entry continuing that turn would read (`readTurnOrigin` over an unstamped system entry,
 * so the session's last turn), judged as that turn. A session that records no last turn reads outside, as an unstamped
 * turn does. Not unattended by itself: only that turn's own facts (its origin, its jobs' marks) make it so.
 */
export function readSessionLastTurnUseContext(sessionKey: string): TurnUseContext {
  const origin = withSessionPassOnMark(
    readTurnOrigin({ sessionKey, inputSystemEntry: LAST_TURN_CONTINUATION }),
    sessionKey,
  );
  return withTurnPool(turnUseContext(origin), sessionKey);
}

/** The runtime's own entry with no stamp of its own: what continues the session's last turn (`readTurnOrigin`). */
const LAST_TURN_CONTINUATION = Object.freeze({ kind: "last-turn-continuation" });
