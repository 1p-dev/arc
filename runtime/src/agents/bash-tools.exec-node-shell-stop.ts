/**
 * Stop, for a command on a paired computer that a turn is waiting for.
 *
 * The turn ends at once. The command is ended behind it with `shell.close`, the one way to end a run there: it ends the
 * shell too, so the chat's next command starts in a fresh one, as after `process kill`.
 */

import { withTimeout } from "../infra/timeout.js";
import { logInfo, logWarn } from "../logger.js";

/** A computer that is just reconnecting is back within seconds; past these tries the command is left to its limit. */
const CLOSE_TRIES = 6;
const CLOSE_AGAIN_MS = 10_000;
/** A run that was ended answers its own call almost at once. */
const RUN_ENDS_WITHIN_MS = 3_000;

/** `pending`, or a rejection with the signal's reason the moment the turn is stopped. */
export async function untilStopped<T>(pending: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return signal ? await withTimeout(() => pending, { signal }) : await pending;
}

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * End the run of a call nobody waits for any more. Closing once is not enough: the close can overtake a run that was
 * only just sent, or meet a computer that is reconnecting. It is done when the shell was closed and the call is over;
 * a started run answers before it ends, so for one the close has to come after the answer.
 */
export async function endStoppedRun(params: {
  runId: string;
  nodeId: string;
  /** The run's own `shell.run` call. */
  call: Promise<unknown>;
  streams: boolean;
  close: () => Promise<unknown>;
  /** The shell is closed: the chat may use it again. */
  onEnded: () => void;
  /** Whether it ended is not known: the chat's next command keeps off that shell. */
  onLeft: () => void;
  delays?: { againMs: number; endsWithinMs: number };
}): Promise<void> {
  const { againMs, endsWithinMs } = params.delays ?? { againMs: CLOSE_AGAIN_MS, endsWithinMs: RUN_ENDS_WITHIN_MS };
  let over = false;
  const call = params.call.then(
    () => {
      over = true;
    },
    () => {
      over = true;
    },
  );
  for (let attempt = 1; attempt <= CLOSE_TRIES; attempt += 1) {
    const overBefore = over;
    let closed = false;
    try {
      await params.close();
      closed = true;
    } catch (error) {
      logWarn(`exec: could not stop run ${params.runId} on ${params.nodeId} (try ${attempt}): ${String(error)}`);
    }
    if (closed) {
      await Promise.race([call, wait(endsWithinMs)]);
      if (overBefore || (over && !params.streams)) {
        logInfo(`exec: stopped run ${params.runId} on ${params.nodeId}`);
        params.onEnded();
        return;
      }
    }
    if (attempt < CLOSE_TRIES && !(closed && over)) {
      await wait(againMs);
    }
  }
  params.onLeft();
}
