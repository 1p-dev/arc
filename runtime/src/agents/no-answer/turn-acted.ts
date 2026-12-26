/**
 * Whether a turn may have done something before it failed: it wrote words or started a tool. The card offers no button
 * that runs such a turn again. Noted as it happens and never taken back while the turn lasts: an attempt's own lists are
 * emptied when a compaction makes it start over. Kept by run id, since each model of a walk runs in a run of its own.
 * What nobody recorded counts as "may have".
 */

import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/** Far more turns than one gateway walks at once: a run outside a walk leaves its record. */
const MAX_TURNS = 256;

/** `open`: an attempt is running, or threw without saying how it ended. */
type Turn = { acted: boolean; open: boolean };

const turns = resolveGlobalSingleton(Symbol.for("player-one.agents.turn-acted.v2"), () => new Map<string, Turn>());

function turnOf(runId: string, acted: boolean): Turn {
  const known = turns.get(runId);
  if (known) {
    return known;
  }
  const turn: Turn = { acted, open: false };
  turns.set(runId, turn);
  const oldest = turns.size > MAX_TURNS ? turns.keys().next().value : undefined;
  if (oldest !== undefined) {
    turns.delete(oldest);
  }
  return turn;
}

/** A walk begins or ends: a scheduled job's turns share one run id. */
export function forgetTurnActed(runId: string | undefined): void {
  if (runId) {
    turns.delete(runId);
  }
}

/** A run of the turn starts. One that continues a turn nobody recorded can't tell what came before it. */
export function noteTurnRunStarts(runId: string, continues: boolean): void {
  turnOf(runId, continues);
}

/** The turn wrote words or started a tool, or keeps no record of what it did (a model that runs as a program). */
export function noteTurnActed(runId: string | undefined): void {
  if (runId) {
    turnOf(runId, true).acted = true;
  }
}

/** One attempt, from its start. Until `ended` is called, as when it throws, the turn counts as one that may have acted. */
export function watchTurnAttempt(runId: string): { ended: (acted: boolean) => void } {
  const turn = turnOf(runId, true);
  turn.open = true;
  return {
    ended: (acted) => {
      turn.open = false;
      turn.acted ||= acted;
    },
  };
}

export function turnMayHaveActed(runId: string | undefined, anyDispatched: boolean): boolean {
  const turn = runId ? turns.get(runId) : undefined;
  return turn ? turn.acted || turn.open : anyDispatched;
}
