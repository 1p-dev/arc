/**
 * Stopping a turn that is running on somebody else's machine.
 *
 * WHY IT IS A DIFFERENT PROBLEM FROM STOPPING A LOCAL ONE. A person pressing
 * Stop in a chat with an imported agent has nothing local to abort: there is no
 * run here, no abort controller and no session lane to clear. The work is a
 * model call on the other instance, spending the other operator's money, and
 * the only thing that can stop it is a request to that instance. Before this,
 * `transport.cancel` had no production caller at all -- the protocol operation
 * existed and nothing ever reached it -- so Stop on a remote chat silently did
 * nothing and the host ran to completion.
 *
 * REQUESTED IS NOT STOPPED, and the store keeps them apart. A cancel is a
 * REQUEST (`docs/conversations.md`: "requested cancellation is not terminal
 * success"), so the task's state column is untouched and the request is stamped
 * beside it; only a terminal state the peer reports settles the row, including
 * a completion that beat the cancel.
 *
 * WHO MAY ASK, AND WHERE THIS IS WIDER THAN THE LOCAL RULE. The local abort's
 * test is `canRequesterAbortChatRun` (`gateway/server-methods/chat.ts`), and it
 * is about who OWNS the run: an admin may abort anything, and otherwise the
 * requester's device or connection must match the one that started it. That is
 * a different question from "who may send into this chat", and comparing
 * against `chat.send` -- which is what the first version of this docstring did
 * -- compares against the wrong rule. The independent review of chunk C part 1
 * (K8) is right about that.
 *
 * A remote turn has no local run, so there is no `ownerDeviceId` or
 * `ownerConnId` to compare and the local test cannot be applied as it stands.
 * The consequence is real and is stated rather than implied: a SECOND DEVICE on
 * this instance, which the local rule would refuse, can stop a remote turn in a
 * chat it can reach. The durable fix is to record the requesting device or
 * connection on the task row when the send is made and compare it here; that is
 * a schema slot, so it belongs with part 2 rather than being improvised now.
 * Until then this is a deliberate widening, named against the rule it widens.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { listA2aTasksForContext, markA2aTaskCancelRequested, recordA2aTaskState } from "../store/tasks.js";
import { getA2aTransport } from "../transport/types.js";
import type { A2aTransport } from "../transport/types.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

export type A2aCancelSummary = {
  /** Tasks this instance asked the peer to stop. */
  requested: number;
  /** Tasks the peer answered about with a terminal state, cancel or completion. */
  settled: number;
  /** Tasks whose cancel could not be delivered or was refused. */
  unreachable: number;
};

/**
 * Ask the other instance to stop every turn this chat has in flight.
 *
 * Best effort and never throws: a person's Stop must not fail because a peer is
 * unreachable, and the local half of the abort has already happened by the time
 * this runs. What it leaves behind is a durable record -- a cancel request on
 * each task row -- so a late completion is still visible and a reader can tell
 * a stopped exchange from an abandoned one.
 */
export async function cancelA2aDirectChatTurns(params: {
  sessionKey: string;
  /** The bound transport by default; a test passes its own. */
  transport?: A2aTransport | null;
  now?: () => number;
}): Promise<A2aCancelSummary> {
  const now = params.now ?? Date.now;
  const summary: A2aCancelSummary = { requested: 0, settled: 0, unreachable: 0 };
  const transport = params.transport ?? getA2aTransport();
  if (!transport) {
    return summary;
  }
  // The chat's own conversations, and only the ones it OWNS as client: a
  // hosted conversation is the other instance's to cancel, and a revoked or
  // deleted one has nothing running.
  const contexts = listA2aContextsForSession(params.sessionKey).filter(
    (context) => context.state === "active" && context.role === "client",
  );
  for (const context of contexts) {
    for (const task of listA2aTasksForContext(context.contextKey)) {
      if (isTerminalA2aTaskState(task.state)) {
        continue;
      }
      let outcome;
      try {
        outcome = await transport.cancel({
          correlation: {
            kind: "initiating_request",
            grantId: context.grantId,
            peerContextId: context.peerContextId,
            // The cancel's own id, so it is never mistaken for one of the
            // conversation's messages in a log or a dedupe.
            messageId: `cancel:${task.peerTaskId}`,
            peerTaskId: task.peerTaskId,
          },
          peerTaskId: task.peerTaskId,
        });
      } catch (error) {
        summary.unreachable += 1;
        log.warn(
          `evt=a2a_cancel_failed context=${context.contextKey} task=${task.peerTaskId}` +
            ` detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
        );
        continue;
      }
      if (outcome.status === "settled") {
        await recordA2aTaskState({
          contextKey: context.contextKey,
          grantId: context.grantId,
          peerTaskId: task.peerTaskId,
          state: outcome.state,
          now,
        });
        summary.settled += 1;
        continue;
      }
      if (outcome.status === "refused") {
        summary.unreachable += 1;
        log.warn(
          `evt=a2a_cancel_refused context=${context.contextKey} task=${task.peerTaskId} reason=${outcome.reason}`,
        );
        continue;
      }
      // `requested` and `uncertain` both leave the work possibly still running,
      // and both are recorded the same way: the request is a fact, the outcome
      // is not yet one.
      await markA2aTaskCancelRequested(task.taskKey, now);
      summary.requested += 1;
      if (outcome.status === "uncertain") {
        log.info(
          `evt=a2a_cancel_uncertain context=${context.contextKey} task=${task.peerTaskId}` +
            ` detail=${JSON.stringify(outcome.detail)}`,
        );
      }
    }
  }
  return summary;
}
