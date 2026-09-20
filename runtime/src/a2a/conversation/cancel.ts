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
 * WHO MAY ASK. A remote chat's turn has no local run and therefore no run
 * owner, so the ownership test the local abort applies has nothing to compare.
 * The rule instead is the one the capability itself implies: whoever may send
 * into this chat may stop what that send started, and sending is strictly the
 * more powerful of the two -- it spends the host's budget and this only asks it
 * to stop spending. `chat.abort` already stands behind the same session
 * authority `chat.send` does.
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
