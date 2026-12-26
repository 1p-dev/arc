/**
 * The input queue's hold on a session that a steer restarts.
 *
 * A steer into a turn that cannot take it cuts that turn and starts another on its message. The cut frees the session,
 * and the input queue used to claim the oldest waiting message at once and start a turn on it, so the steer, sent
 * because it could not wait, ran behind one more whole turn. The session is fenced from before the cut, as a stop
 * fences it (`halt-fence.ts`), until the steer's run has its place: it started, or it waits in the session's lane,
 * where whatever is claimed next comes after it. The fence only holds: what waits is delivered afterwards.
 */
import { onAgentEvent, QUEUED_LIFECYCLE_PHASE } from "../infra/agent-events.js";
import { fenceSessionForRestart, HALT_FENCE_TTL_MS } from "./halt-fence.js";

/** The phases that say a run has its place, or never will. */
const PLACED_PHASES: ReadonlySet<unknown> = new Set([QUEUED_LIFECYCLE_PHASE, "start", "end", "error"]);

/**
 * Hold the session's queue until the run `runId` has its place. Call it before the running turn is cut. The returned
 * function lets go at once, for a restart that failed. A stop's fence, put up before or since, is left to that stop.
 */
export function holdQueueForSteerRestart(sessionKey: string, runId: string): () => void {
  const liftFence = fenceSessionForRestart(sessionKey);
  let held = true;
  const letGo = () => {
    if (!held) {
      return;
    }
    held = false;
    clearTimeout(expiry);
    stopListening();
    liftFence();
  };
  const stopListening = onAgentEvent((event) => {
    if (event.runId === runId && event.stream === "lifecycle" && PLACED_PHASES.has(event.data.phase)) {
      letGo();
    }
  });
  const expiry = setTimeout(letGo, HALT_FENCE_TTL_MS);
  expiry.unref?.();
  return letGo;
}
