/**
 * The turns the input queue has handed over, each from its hand-over to its end, and whether it was cut.
 *
 * A cut turn can still wait for its place, minutes on a busy installation, before it ends: until then its lane, its
 * place in the queue for a turn and the dispatch's own mark (`beginPendingSessionTurn`) all still hold it. While it
 * waits there it does nothing, so whoever asks whether its session is at work leaves it out (`session-turn-coming.ts`).
 * Before that it counts, cut or not: its preparation reads the session's row once and writes that copy back
 * (`commands/agent.ts`, `persistSessionEntry`), its label included, so the label must not pass on meanwhile.
 * The cut is kept with the turn, not with its run id, which a second try of the same message uses again.
 */
import { resolveGlobalMap } from "../../shared/global-singleton.js";

type HandedOverTurn = {
  runId: string;
  /** The gateway holds it: from here a stop finds its run and cuts it. */
  accepted: boolean;
  cut: boolean;
};

const turnsBySession = resolveGlobalMap<string, Set<HandedOverTurn>>(Symbol.for("player-one.handedOverTurns"));

/** Keeps a turn from its hand-over: `accepted` once the gateway holds it, `end` when it is over, however it ended. */
export function handOverSessionTurn(params: { sessionKey: string; runId: string }): {
  accepted: () => void;
  end: () => void;
} {
  const { sessionKey, runId } = params;
  const turn: HandedOverTurn = { runId, accepted: false, cut: false };
  const turns = turnsBySession.get(sessionKey) ?? new Set<HandedOverTurn>();
  turns.add(turn);
  turnsBySession.set(sessionKey, turns);
  return {
    accepted: () => {
      turn.accepted = true;
    },
    end: () => {
      turns.delete(turn);
      if (turns.size === 0 && turnsBySession.get(sessionKey) === turns) {
        turnsBySession.delete(sessionKey);
      }
    },
  };
}

/** The run was stopped (`gateway/chat-abort.ts`): its turn, if one was handed over, was cut. */
export function markHandedOverTurnCut(sessionKey: string, runId: string): void {
  for (const turn of turnsBySession.get(sessionKey) ?? []) {
    if (turn.runId === runId) {
      turn.cut = true;
    }
  }
}

/** Is a turn of this session handed over that has not ended, one that was cut and whose run `waits` left out? */
export function hasHandedOverTurn(sessionKey: string, waits: (runId: string) => boolean): boolean {
  return [...(turnsBySession.get(sessionKey) ?? [])].some((turn) => !turn.cut || !waits(turn.runId));
}

/** Is a turn of this session handed over but not held by the gateway yet, so that a stop finds nothing of it to cut? */
export function isSessionTurnPreparing(sessionKey: string): boolean {
  return [...(turnsBySession.get(sessionKey) ?? [])].some((turn) => !turn.accepted && !turn.cut);
}
