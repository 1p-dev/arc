import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { isGatewayDraining, isGatewayDrainingError } from "../../process/command-queue.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { drainRefusalOf, isModelFallbackFailureError } from "../model-fallback-failure.js";
import {
  findRecordedSessionInputOutcome,
  isSessionInputPending,
  markHarnessPromptPending,
  readComposerQueueState,
} from "./store.js";

const log = createSubsystemLogger("gateway/session-input");

/**
 * Whether a failure is the gateway refusing a run at admission because it is
 * draining for a stop or a restart, with nothing of the turn run: the lane's
 * own error, or the model walk's terminal failure when the refusal ended it and
 * the walk knows that it had started no model (`FallbackAttempt.nothingRan`).
 * The reason `gateway_restarting` alone doesn't say that: an earlier model of
 * the walk may have called tools.
 *
 * Read off the failure, never off the drain flag. A turn that started and then
 * failed while the gateway drained is a different thing: it may have called
 * tools, and running its input again would repeat them.
 */
function isGatewayDrainRefusal(failure: unknown): boolean {
  return (
    isGatewayDrainingError(failure) ||
    (isModelFallbackFailureError(failure) && drainRefusalOf(failure.attempts)?.nothingRan === true)
  );
}

/**
 * Whether a failed turn's input stays with the session-input queue, so its
 * failure must not write it into the transcript.
 *
 * The queue reads its input's key in the transcript as proof the input was
 * delivered. A turn the drain refused at admission, written as a failed user
 * turn, was read that way on mai (2026-11-10, private-repo task
 * teammate-message-lost-at-gateway-shutdown): the next process settled the row
 * without running it, and the message sat unanswered. Such a turn is left out,
 * and the next process runs it and writes it, once.
 *
 * Only a refusal at admission qualifies (`isGatewayDrainRefusal`). Every other
 * failure is written as before, the drain notwithstanding, so that a turn which
 * ran is settled by the transcript check and never run twice.
 *
 * The two failed-turn writers ask this with the failure in hand,
 * `persistFailedUserTurn` and the gateway's request-failure record. The queue
 * identifies its input by the run's client message id, which the session-input
 * dispatch sets to the row's key.
 */
export function isDrainRefusalHeldByQueue(params: {
  failure: unknown;
  sessionKey?: string;
  clientMessageId?: string;
}): boolean {
  return isGatewayDrainRefusal(params.failure) && queueHoldsInput(params.sessionKey, params.clientMessageId);
}

/** Whether the queue still has the row of a turn's message, named by the run's client message id. */
export function queueHoldsInput(session: string | undefined, messageId: string | undefined): boolean {
  const sessionKey = session?.trim();
  const clientMessageId = messageId?.trim();
  if (!sessionKey || !clientMessageId) {
    return false;
  }
  try {
    return isSessionInputPending(getPlayerOneDb(), sessionKey, clientMessageId);
  } catch (error) {
    // An unreadable queue cannot prove it holds the input; record the failure
    // as before rather than lose the message from both places.
    log.warn(
      `evt=session-input-drain-hold-unreadable sessionKey=${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * Whether a failed queued user turn should stay out of the transcript while the
 * session-input queue still holds it for retry (or composer hold) because
 * nothing of the turn had started yet (no tool call, no visible answer, no
 * unobservable external run). Kept apart from `isDrainRefusalHeldByQueue` so
 * direct sends, stopped turns, turns that already started, and `consumeOnClaim`
 * rows keep persisting their failed user row as before.
 */
export function isRetryableSessionInputHeldByQueue(params: {
  sessionInputDispatch?: boolean;
  stopped?: boolean;
  workStarted?: boolean;
  sessionKey?: string;
  clientMessageId?: string;
}): boolean {
  if (!params.sessionInputDispatch || params.stopped || params.workStarted) {
    return false;
  }
  const sessionKey = params.sessionKey?.trim();
  const clientMessageId = params.clientMessageId?.trim();
  if (!sessionKey || !clientMessageId) {
    return false;
  }
  try {
    return isSessionInputPending(getPlayerOneDb(), sessionKey, clientMessageId);
  } catch (error) {
    log.warn(
      `evt=session-input-retry-hold-unreadable sessionKey=${sessionKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * What the card of a turn the drain refused may say of its message: `true` when the next process answers it by itself,
 * `false` when Arc holds nothing and it has to be sent again, undefined when neither is certain. `true` is a promise to
 * the person, so it asks more than `isDrainRefusalHeldByQueue`: a paused queue keeps its row until someone runs it, and
 * an Engram input needs an admission the next process doesn't have. A message somebody discarded is not asked for again.
 *
 * Only for a turn that started no model and is not in the transcript: the next process settles one that is, unrun.
 */
export function isMessageHeldForNextProcess(params: {
  sessionKey?: string;
  clientMessageId?: string;
}): boolean | undefined {
  const sessionKey = params.sessionKey?.trim();
  const clientMessageId = params.clientMessageId?.trim();
  if (!sessionKey || !clientMessageId || isEngramAgentId(resolveAgentIdFromSessionKey(sessionKey))) {
    return undefined;
  }
  try {
    const db = getPlayerOneDb();
    if (isSessionInputPending(db, sessionKey, clientMessageId)) {
      return readComposerQueueState(db, sessionKey).paused ? undefined : true;
    }
    return findRecordedSessionInputOutcome(db, sessionKey, clientMessageId) === "dropped" ? undefined : false;
  } catch (error) {
    log.warn(
      `evt=session-input-drain-words-unreadable sessionKey=${sessionKey} ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

/**
 * The not-yet-sent mark of one harness turn's queued message (`markHarnessPromptPending` in `store.ts`): `set` as the
 * turn begins, `sent` just before its prompt goes to the harness, and `settle` when the turn ends. A turn that ends
 * with the prompt unsent takes the mark off, so it settles as before, unless the gateway is draining: then the mark
 * stays, and the next process runs the message again, once. A hard crash runs no `settle`, and the mark stays too.
 *
 * Without a client message id (a message sent straight, not from the queue, or a system turn) it does nothing. A
 * mark that cannot be written is logged and never fails the turn: the transcript then decides, as before.
 */
export function createHarnessPromptMark(params: {
  sessionKey: string;
  clientMessageId?: string;
  draining?: () => boolean;
}): { set: () => void; sent: () => void; settle: () => void } {
  const idempotencyKey = params.clientMessageId?.trim();
  const draining = params.draining ?? isGatewayDraining;
  let promptSent = false;
  const write = (pending: boolean) => {
    if (!idempotencyKey) {
      return;
    }
    try {
      markHarnessPromptPending(getPlayerOneDb(), { sessionKey: params.sessionKey, idempotencyKey, pending });
    } catch (error) {
      log.warn(
        `evt=session-input-harness-prompt-mark-failed sessionKey=${params.sessionKey} pending=${pending}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  return {
    set: () => write(true),
    sent: () => {
      promptSent = true;
      write(false);
    },
    settle: () => {
      if (!promptSent && !draining()) {
        write(false);
      }
    },
  };
}
