/**
 * A run's turn context for the accounts it may use (`sessions/turn-use-context.ts`), read from the same facts and the
 * same origin read the run holds (`readTurnOrigin`, marked by `withSessionPassOnMark`), so a caller that chooses
 * accounts before the run starts (the fallback walk) and the run itself judge the turn alike.
 */

import { type TurnEntryFacts, type TurnUseContext, turnUseContext } from "../sessions/turn-use-context.js";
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

/** The context of the turn a run is about to run, read as the run reads its origin. */
export function readTurnUseContextOfRun(run: TurnOriginRun): TurnUseContext {
  return turnUseContext(withSessionPassOnMark(readTurnOrigin(run), run.sessionKey), turnEntryFactsOfRun(run));
}
