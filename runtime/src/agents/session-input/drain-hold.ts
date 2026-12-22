import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { isGatewayDraining, isGatewayDrainingError } from "../../process/command-queue.js";
import { isFailoverError } from "../failover-error.js";
import { isSessionInputPending, markHarnessPromptPending } from "./store.js";

const log = createSubsystemLogger("gateway/session-input");

/**
 * Whether a failure is the gateway refusing a run at admission because it is
 * draining for a stop or a restart: the lane's own error, or the model walk's
 * terminal failure when every attempt ended on it (`gateway_restarting`).
 * Nothing of such a turn ran.
 *
 * Read off the failure, never off the drain flag. A turn that started and then
 * failed while the gateway drained is a different thing: it may have called
 * tools, and running its input again would repeat them.
 */
function isGatewayDrainRefusal(failure: unknown): boolean {
  return isGatewayDrainingError(failure) || (isFailoverError(failure) && failure.reason === "gateway_restarting");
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
  const sessionKey = params.sessionKey?.trim();
  const clientMessageId = params.clientMessageId?.trim();
  if (!sessionKey || !clientMessageId || !isGatewayDrainRefusal(params.failure)) {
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
