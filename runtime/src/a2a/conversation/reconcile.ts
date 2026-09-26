/**
 * What a peer's frames mean, and what to do when they stopped arriving.
 *
 * TWO HALVES OF ONE FACT, IN ONE FILE ON PURPOSE. `absorbA2aInboundEvent` is
 * what a LIVE stream feeds; `reconcileA2aExchange` is what a reconnect feeds.
 * The design's own claim -- recorded in the round log and repeated in
 * `reply-source.ts` -- is that "a reconnect that reconciles from the transcript
 * gives the same answer as the stream that was lost". That is true only while
 * both paths do the same thing with a frame, and the cheapest way to keep it
 * true is for there to be one function rather than two that agree today.
 *
 * WHAT RECONCILIATION IS FOR. Three separate paths used to end with the
 * person's message in the chat and nothing else, for ever (the independent
 * review's F5): a send whose response was lost, a host turn that outlived the
 * peer's deadline, and a stream that dropped mid-answer. None of them is a
 * failure; all three are "this instance stopped knowing". So the question is
 * asked of the only party that can answer it -- the other instance -- and what
 * the chat could not otherwise know is said in it (`delivery-state.ts`).
 *
 * EXACTLY ONCE, NEVER TWICE -- AND THE BOUND ON "ONCE" IS WORTH KNOWING.
 * Nothing here resends: `resubscribe` names a task the peer already has, so no
 * turn can be duplicated on the other machine. A reply that arrives again is
 * appended once, because a reply's message id is the host's own transcript
 * entry id and `a2aCorrelationKey` deliberately leaves the task id out of the
 * idempotency key -- so the same row arriving under a second task id is the
 * same message. The KEY is exact. The LOOKUP behind it is a scan of the last
 * megabyte of the importer's transcript rather than a uniqueness index
 * (`sessions/transcript-idempotency.ts` states that plainly about itself), so
 * "once" means once within that window. What keeps the window from mattering
 * is on the HOSTING side: a resubscribe sends from the mark stored on its task
 * row rather than from the conversation's tail, so what can arrive again is
 * this task's own reply and what was sent after it, never every earlier
 * exchange in the conversation. That holds for a FINISHED task too, which is
 * read once from its mark and never watched: it is how a message the other
 * side's agent sends after our request has ended is collected, so a pull of a
 * finished task replays that task's own sends beside anything new. Raised by
 * the independent review of chunk C part 1 (K5 and K7); the mark is the durable
 * half of K5 and it landed in part 2.
 *
 * THE REPLAY NO LONGER LEANS ON THE SCAN. This instance remembers, on the
 * conversation's row, the host entry ids it has already taken into the chat
 * (the newest `A2A_RECEIVED_REPLY_IDS_KEPT`), and a frame carrying one of them
 * is not handed to the ingress again (`absorbA2aInboundEvent`). The HOST cannot
 * be the one to skip, though it keeps a "carried up to" mark: carried there
 * means handed to a stream, and no frame on this wire says it arrived. The
 * question a finished task is asked after a lost stream and the question a
 * late pull asks are the same request, so a host that skipped what it had
 * carried would answer the first with nothing, and the answer the lost stream
 * held would be gone. Only this side knows what it holds, so this side
 * decides, and it skips only what it recorded taking. The ingress's own lookup
 * stays behind it for anything older than the list.
 *
 * THE RESUBSCRIBE IS ASKED WHATEVER `tasks/get` SAID, a terminal state
 * included, and that is load-bearing for the same reason: a finished task is
 * exactly where a late send is waiting. `reconcile.test.ts` pins it.
 *
 * The ingress is where deduplication is decided, and this module goes through
 * the ingress for the same reason the live path does: deciding here would be a
 * second owner of the rule that stops a reflection loop.
 *
 * REUSE. `receiveA2aPeerMessage` (the ingress), `recordA2aTaskState` (the
 * store), `isTerminalA2aTaskState` (the vocabulary), `noteA2aDeliveryState`
 * (the chat's own notice). New mechanism count: zero.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { hasA2aContextReceivedReply, recordA2aContextReceivedReply } from "../store/contexts.js";
import { recordA2aTaskState } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import type { A2aInboundEvent, A2aTransport } from "../transport/types.js";
import { a2aTaskKey, isKeyableSegment } from "./correlation.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import { notifyA2aArtifact } from "./native-state.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * Feed one frame from the peer to the ingress, or record what it was.
 *
 * Only a message is conversational. A status is the task moving and an artifact
 * is section 03's; neither wakes anything, which is `docs/conversations.md`'s
 * rule that a receipt is not a message.
 *
 * AN ARTIFACT IS HANDED ON, NEVER HANDLED. Its id and the set offer it carries,
 * untouched, go to the passive observers (`native-state.ts`), and what an offer
 * is worth is decided there: this layer must not reach the file transfer graph,
 * and nothing else a peer's artifact says is of use to anybody. Because both the
 * live stream and the reconnect come through here, a reply that arrives late by
 * the pull carries its files the same way the stream would have.
 *
 * A MESSAGE THIS INSTANCE HAS ALREADY TAKEN IS NOT TAKEN AGAIN. Its id is the
 * host's transcript entry id, remembered on the conversation's row once the
 * ingress has it in the chat (appended, queued, or already there). A replay --
 * a late pull answered with the task's own sends, a reconnect -- hands those
 * to nobody. Only what was recorded is skipped, so a frame that never made it
 * in is still handed over however old it is.
 */
export async function absorbA2aInboundEvent(params: {
  event: A2aInboundEvent;
  context: A2aContext;
  grantId: string;
  publishedAgentName: string;
  receive: typeof receiveA2aPeerMessage;
  now: () => number;
}): Promise<void> {
  const { event } = params;
  if (event.kind === "message") {
    const contextKey = params.context.contextKey;
    if (hasA2aContextReceivedReply(contextKey, event.peerMessageId)) {
      return;
    }
    const outcome = await params.receive(
      { grantId: params.grantId, event, publishedAgentName: params.publishedAgentName },
      { now: params.now },
    );
    // In the chat: appended as the remote agent's row (`accepted`), handed to a
    // local agent's queue (`delivered`), or found already there (`duplicate`).
    const status = outcome.state.status;
    if (status === "accepted" || status === "delivered" || status === "duplicate") {
      await recordA2aContextReceivedReply({ contextKey, entryId: event.peerMessageId, now: params.now });
    }
    return;
  }
  if (event.kind === "task_status") {
    await recordA2aTaskState({
      contextKey: params.context.contextKey,
      grantId: params.grantId,
      peerTaskId: event.peerTaskId,
      state: event.state,
      ...(event.seq === undefined ? {} : { seq: event.seq }),
      now: params.now,
    });
    return;
  }
  if (event.kind === "task_artifact" && isKeyableSegment(event.peerTaskId)) {
    // The conversation is THIS instance's row, never the frame's own context id.
    notifyA2aArtifact({
      grantId: params.grantId,
      contextKey: params.context.contextKey,
      taskKey: a2aTaskKey(params.grantId, event.peerTaskId),
      localSessionKey: params.context.localSessionKey,
      atMs: params.now(),
      artifactId: event.artifactId,
      ...(event.offer === undefined ? {} : { offer: event.offer }),
    });
  }
}

/**
 * Wait for a chain of absorbs and report whether all of them landed.
 *
 * ONE OWNER FOR ONE RULE. Both the live send and the reconnect build a promise
 * chain of `absorbA2aInboundEvent` calls, and both have a failure mode that
 * must not be reported as the most alarming of the delivery states: a frame
 * that could not be written here says nothing about whether the message
 * reached the other instance. The rule was applied on one side and not the
 * other until the independent review of chunk C part 1 (K4) said so, which is
 * exactly the shape a second copy of a rule takes.
 */
export async function settleA2aAbsorbChain(pending: Promise<void>, where: string): Promise<boolean> {
  try {
    await pending;
    return true;
  } catch (error) {
    log.warn(
      `evt=a2a_absorb_failed ${where}` +
        ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
    );
    return false;
  }
}

/**
 * What became of one exchange, once this instance stopped hearing about it.
 *
 * About the EXCHANGE, not only the delivery, because that is the question the
 * person asked: they wanted an answer, not a receipt.
 *
 *   `finished`  the other instance had it and ended it well; whatever it said
 *               has been read back into the chat
 *   `working`   the other instance has it and the turn is still running. NOT a
 *               worry and nothing is said: the reply comes on a later pull
 *   `failed`    the other instance has no record of it, or ended it badly
 *   `unknown`   nothing could be established, or part of the answer could not
 *               be recorded here
 *
 * Only the last two are ever said in the chat (`delivery-state.ts`).
 */
export type A2aExchangeReconciliation = { state: "finished" | "working" | "failed" | "unknown"; detail: string };

export async function reconcileA2aExchange(params: {
  context: A2aContext;
  /** The task the peer named. Absent means it never named one. */
  peerTaskId?: string;
  /** The message id this exchange was sent under, for the correlation. */
  messageId: string;
  transport: A2aTransport;
  publishedAgentName: string;
  receive?: typeof receiveA2aPeerMessage;
  now?: () => number;
}): Promise<A2aExchangeReconciliation> {
  const now = params.now ?? Date.now;
  const receive = params.receive ?? receiveA2aPeerMessage;
  const context = params.context;
  const correlation = {
    kind: "initiating_request" as const,
    grantId: context.grantId,
    peerContextId: context.peerContextId,
    messageId: params.messageId,
  };

  if (!params.peerTaskId) {
    // NOTHING TO ASK ABOUT. A send whose response was lost before the peer
    // named a task leaves no handle: `listTasks` is refused on this surface by
    // design, and a context id alone cannot be turned into "did you get my
    // message". Answering `failed` here would be inventing a fact, and
    // answering `recovered` would be the HTTP-write optimism the design
    // forbids. So it stays unknown, which is what it is.
    return {
      state: "unknown",
      detail: "the other instance never named a task for it, so there is nothing to ask after",
    };
  }

  const fetched = await params.transport.fetchTask({ correlation, peerTaskId: params.peerTaskId });
  if (fetched.status === "absent") {
    // The peer ANSWERED, and its answer was "there is no such task". That is a
    // fact about delivery and the only thing `absent` means.
    return { state: "failed", detail: "the other instance has no record of that exchange" };
  }
  if (fetched.status === "unavailable") {
    return { state: "unknown", detail: `the other instance could not be asked: ${fetched.detail}` };
  }

  // The peer HAS the task, so the message arrived. What is left is its answer,
  // which is on the peer's side of the wire and reachable only by asking for it
  // again. The state is recorded first: it is true whatever the resubscribe
  // then does, and a resubscribe that fails must not lose it.
  await recordA2aTaskState({
    contextKey: context.contextKey,
    grantId: context.grantId,
    peerTaskId: fetched.task.peerTaskId,
    state: fetched.task.state,
    now,
  });

  // Declared before the stream starts: the callback chains onto it, and a frame
  // can arrive before the call that created the stream has returned.
  let pending: Promise<void> = Promise.resolve();
  const resumed = await params.transport.resubscribe({ correlation, peerTaskId: params.peerTaskId }, (event) => {
    // Serialised behind one chain for the reason the live path serialises:
    // the frames arrive in the peer's order and the ingress must see them in
    // it, and an async callback per frame would interleave a status with the
    // message it belongs to.
    pending = pending.then(async () => {
      await absorbA2aInboundEvent({
        event,
        context,
        grantId: context.grantId,
        publishedAgentName: params.publishedAgentName,
        receive,
        now,
      });
    });
  });
  const pendingSettled = await settleA2aAbsorbChain(pending, `context=${context.contextKey} task=${params.peerTaskId}`);

  if (resumed.status === "refused") {
    return {
      state: "unknown",
      detail: `the other instance has it and would not say what it answered: ${resumed.detail ?? resumed.reason}`,
    };
  }
  if (resumed.status === "uncertain") {
    return {
      state: "unknown",
      detail: `the other instance has it and its answer could not be read back: ${resumed.detail}`,
    };
  }
  const finalState = resumed.taskState ?? fetched.task.state;
  if (!pendingSettled) {
    // A frame the peer sent could not be written here, so what this chat holds
    // may be short of what was said. That is worth a line.
    return { state: "unknown", detail: "part of the other instance's answer could not be recorded here" };
  }
  if (!isTerminalA2aTaskState(finalState)) {
    // The peer has the message and the work is still going. Ordinary for a long
    // turn: the host says when it has settled and the next pull collects it.
    return { state: "working", detail: `the other instance has it and the exchange has not finished (${finalState})` };
  }
  // A TERMINAL STATE IS NOT A SUCCESSFUL ONE. `failed` and `rejected` are
  // terminal too, and they leave the person's message with nothing after it.
  if (finalState !== "completed" && finalState !== "canceled") {
    return { state: "failed", detail: `the other instance ended the exchange as ${finalState}` };
  }
  return { state: "finished", detail: `the other instance finished it (${finalState})` };
}
