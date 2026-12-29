import { TURN_GIVEN_BACK } from "../../infra/run-error-code.js";
import { isCommandLaneWithdrawn, isLaneClearedForRestart } from "../../process/command-queue.js";
import { queueHoldsInput } from "./drain-hold.js";

/**
 * A queued message whose turn was taken out of its session's lane before it began — either by a steer's restart or by
 * the input queue withdrawing a waiting non-composer turn so the operator's messages run first after a Stop.
 *
 * The input queue hands a message over as soon as nothing is ahead of it there, and its turn then waits in the lane for
 * the running one. When taken out of that lane before starting, the message has not been read: it goes back to the
 * queue, which still holds its row, and is delivered afterwards with no attempt spent.
 *
 * The command that ran the turn decides it once (`commands/agent.ts`) and ends with this error. The gateway then writes
 * nothing of the turn, since the queue reads its message's key in the transcript as proof of delivery, and the queue
 * releases the row with its attempts unspent (`service.ts`). What the first try did before it waited stays done: the
 * message's picks are on its chat, so they are not applied a second time (`store.ts` `giveBack`).
 */
export class TurnGivenBackError extends Error {
  readonly code = TURN_GIVEN_BACK;

  constructor(cause: unknown) {
    super("The turn was taken out of the line before it began; its message waits in the queue again.", { cause });
    this.name = "TurnGivenBackError";
  }
}

/** Whether a turn that ended with `failure` goes back to the queue. Never one that began, or that was stopped. */
export function isTurnGivenBack(params: {
  failure: unknown;
  /** A run of the turn has started: it may have called tools, so its message is never run again. */
  started: boolean;
  stopped: boolean;
  /** The input queue itself withdrew this waiting turn so the operator's messages go ahead of it. */
  withdrawnForOperator?: boolean;
  sessionKey?: string;
  clientMessageId?: string;
}): boolean {
  const takenOut =
    isLaneClearedForRestart(params.failure) ||
    (params.withdrawnForOperator === true && isCommandLaneWithdrawn(params.failure));
  return !params.started && !params.stopped && takenOut && queueHoldsInput(params.sessionKey, params.clientMessageId);
}
