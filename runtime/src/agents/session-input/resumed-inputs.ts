/**
 * What a session resumed from a halt is given: the messages others wrote to it while it was halted (A-1125-49).
 *
 * A message from a session that cannot lift the halt (anyone but its lead) is not run while the session is halted, so
 * it wakes nothing (`pre-halt.ts`, `holdAfterHalt`), and it is kept on the halted row. When its lead or the operator
 * resumes it, each is queued for it again behind the message that resumed it, so they see what came in meanwhile
 * (the Arc lead, 25 Nov 2026: "the message must still be there for its lead or the operator to see when they resume
 * it"). What the halt itself dropped, written before it, stays dropped for the same session.
 *
 * The lift is decided where the session row is written (`gateway/session-lifecycle-state.ts`), which has no queue of
 * its own; the gateway gives this module the queue's door when it starts. The messages stay on the row until the
 * queue has taken them (`drainResumedInputs` there), so a restart in between, or no door yet, loses none.
 */
import { type HaltedInput, resumedInputsOf } from "../halted-inputs.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "./types.js";

/** How the queue key of a held message that was queued again begins; the claim order reads it (`store.ts`). */
export const RESUMED_INPUT_KEY_PREFIX = "resumed:";

type Deliver = (params: DeliverSessionInputParams) => Promise<DeliverSessionInputResult>;

let deliverToQueue: Deliver | undefined;

/** The gateway's queue door, for the lift to queue held messages through; answers the function that unsets it. */
export function setResumedInputDelivery(deliver: Deliver): () => void {
  deliverToQueue = deliver;
  return () => {
    if (deliverToQueue === deliver) {
      deliverToQueue = undefined;
    }
  };
}

/**
 * Queue the messages held while `sessionKey` was halted, oldest first, each once (a retry of the same lift is
 * harmless). Answers the keys of those the queue took, which the caller then takes off the row; one it did not take
 * stays there for the next try. Never throws: a message that cannot be queued is named in the log.
 */
export async function deliverResumedInputs(params: {
  sessionKey: string;
  held: readonly HaltedInput[] | undefined;
  warn?: (message: string) => void;
}): Promise<string[]> {
  const inputs = resumedInputsOf(params.held);
  if (inputs.length === 0) {
    return [];
  }
  const deliver = deliverToQueue;
  if (!deliver) {
    params.warn?.(
      `evt=resumed-inputs-not-delivered sessionKey=${params.sessionKey} count=${inputs.length} reason=no-queue`,
    );
    return [];
  }
  const queued: string[] = [];
  for (const item of inputs) {
    try {
      const result = await deliver({
        sessionKey: params.sessionKey,
        idempotencyKey: `${RESUMED_INPUT_KEY_PREFIX}${params.sessionKey}:${item.idempotencyKey}`,
        input: {
          kind: "user",
          text: item.input.text,
          ...(item.input.inputProvenance ? { inputProvenance: item.input.inputProvenance } : {}),
          ...(item.input.teamChat ? { teamChat: item.input.teamChat } : {}),
        },
        // A turn of its own, after the turn of the message that resumed it.
        steerMode: "defer",
      });
      if (result.status !== "dropped") {
        queued.push(item.idempotencyKey);
      }
    } catch (error) {
      params.warn?.(
        `evt=resumed-input-not-delivered sessionKey=${params.sessionKey} from=${item.from} error=${String(error)}`,
      );
    }
  }
  return queued;
}
