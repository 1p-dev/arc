import { diagnosticLogger as diag } from "../../logging/diagnostic.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";

/**
 * A hint that the embedded run on a session may have just changed whether it
 * takes a mid-turn steer: it was registered, it started streaming, a compaction
 * ended, or it was cleared.
 *
 * `steerEmbeddedPiMessages` (`runs.ts`) decides steerability on the spot, from
 * pi's own streaming flags (`run/queue-handle.ts`) and the subscription's compaction state, so
 * nothing outside the run can see the answer change except through the events
 * that change it. The armed-steer queue (`steering-armed.ts`) used to find out
 * by re-offering every 50 ms for up to 120 s, and every refusal logged a line:
 * 19,038 `steer batch failed ... reason=not_streaming` lines on mai in about six
 * hours on 2026-10-18, all one session whose run sat registered but not
 * streaming. It is now told when to look.
 *
 * A hint, not a state: a listener re-reads the run itself, so a hint that fires
 * for a run that is still not steerable costs one refused re-offer and nothing
 * else. On a process singleton for the same reason as the run registry: the
 * bundler may emit this module into more than one chunk, and the runner that
 * signals and the queue that listens must share one set.
 */

type SteerabilityListener = (sessionId: string) => void;

const listeners = resolveGlobalSingleton(
  Symbol.for("player-one.embeddedRunSteerabilityListeners"),
  () => new Set<SteerabilityListener>(),
);

/** Observe every steerability hint, by pi session id. Returns the unsubscribe. */
export function onEmbeddedRunSteerabilityChange(listener: SteerabilityListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tell the listeners that the run on `sessionId` may have changed. */
export function signalEmbeddedRunSteerabilityChange(sessionId: string | undefined): void {
  if (!sessionId) {
    return;
  }
  for (const listener of listeners) {
    try {
      listener(sessionId);
    } catch (err) {
      diag.warn(`run steerability listener failed: sessionId=${sessionId} err=${String(err)}`);
    }
  }
}
