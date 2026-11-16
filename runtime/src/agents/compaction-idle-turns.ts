import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { log } from "./pi-embedded-runner/logger.js";
import type { RunEmbeddedPiAgentParams } from "./pi-embedded-runner/run/params.js";
import { isSessionTurnRun } from "./pi-embedded-runner/run/session-last-turn.js";

// Where the embedded runner tells the idle timer that a session's turn was
// queued or has ended (private-repo/1p/plans/session-compaction-strategies/sections/06-idle.md#the-timer).
// The gateway sets the observer when it starts its idle timer
// (gateway/idle-compaction.ts) and clears it when it closes; with none set,
// as in a CLI run or a test, a turn arms nothing.

export type IdleCompactionTurn = { sessionKey: string; agentId?: string };

export type IdleCompactionTurnObserver = {
  /** A turn of the session was queued: its idle check is cancelled. */
  turnQueued: (turn: IdleCompactionTurn) => void;
  /** A turn of the session ended, however it ended: its idle check is armed again from its row. */
  turnEnded: (turn: IdleCompactionTurn) => void;
};

const slot = resolveGlobalSingleton(Symbol.for("player-one.idleCompactionTurnObserver"), () => ({
  observer: undefined as IdleCompactionTurnObserver | undefined,
}));

/** Sets the observer, and returns what clears it (only while it is still the one set). */
export function setIdleCompactionTurnObserver(observer: IdleCompactionTurnObserver): () => void {
  slot.observer = observer;
  return () => {
    if (slot.observer === observer) {
      slot.observer = undefined;
    }
  };
}

/**
 * The turn a run is, for the timer, or undefined for a run that is not a turn
 * of its session. A heartbeat's turn is one: it cancels the check while it
 * runs, and its end arms the check again from the row, whose last request a
 * heartbeat never writes (run/session-last-turn.ts, isRepeatableSessionTurn),
 * so a heartbeat never arms a check of its own.
 */
function turnOf(params: RunEmbeddedPiAgentParams): IdleCompactionTurn | undefined {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey || !isSessionTurnRun(params)) {
    return undefined;
  }
  return { sessionKey, ...(params.agentId ? { agentId: params.agentId } : {}) };
}

function notify(event: keyof IdleCompactionTurnObserver, params: RunEmbeddedPiAgentParams): void {
  const observer = slot.observer;
  const turn = observer ? turnOf(params) : undefined;
  if (!observer || !turn) {
    return;
  }
  try {
    observer[event](turn);
  } catch (error) {
    // The turn goes on whatever the timer does.
    log.warn(
      `evt=compaction_idle_observer_failed event=${event} error=${error instanceof Error ? error.name : typeof error}`,
    );
  }
}

/** Called as a run is queued on its session's lane. */
export function noteIdleTurnQueued(params: RunEmbeddedPiAgentParams): void {
  notify("turnQueued", params);
}

/** Called once a run has left its session's lane. */
export function noteIdleTurnEnded(params: RunEmbeddedPiAgentParams): void {
  notify("turnEnded", params);
}
