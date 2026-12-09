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
 * `ownerConnId` to compare. The answer is to record the ones that DO exist:
 * `outbound.ts` stamps the requesting device and connection on the task row at
 * send time, and `mayRequesterCancelA2aTask` below compares them by exactly the
 * local rule -- an admin may stop anything, otherwise the device or the
 * connection must match, and a row with neither recorded allows, which is what
 * `canRequesterAbortChatRun` does for a run with no owner. A second device on
 * this instance is now refused the remote Stop for the same reason it is
 * refused the local one, and the two halves of one RPC agree.
 *
 * A CALLER THAT PASSES NO REQUESTER GETS THE OLD BEHAVIOUR, deliberately and
 * narrowly: the platform's own paths (a revocation, a chat deletion) have no
 * device and no connection, and refusing them would be refusing the instance
 * itself. Only `chat.abort` has a requester, and it passes one.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { listA2aTasksForContext, markA2aTaskCancelRequested, recordA2aTaskState } from "../store/tasks.js";
import { getA2aTransport } from "../transport/types.js";
import type { A2aTransport } from "../transport/types.js";
import { closeA2aReplyWindow } from "./reply-window.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

export type A2aCancelSummary = {
  /** Tasks this instance asked the peer to stop. */
  requested: number;
  /** Tasks the peer answered about with a terminal state, cancel or completion. */
  settled: number;
  /** Tasks whose cancel could not be delivered or was refused. */
  unreachable: number;
  /** Tasks another device started, which this requester may not stop. */
  notYours: number;
};

/**
 * Who is asking, in the shape `chat.abort` already resolves for the local rule.
 *
 * The same three fields `canRequesterAbortChatRun` reads, so the two rules
 * cannot drift into disagreeing about one person.
 */
export type A2aCancelRequester = {
  deviceId?: string;
  connId?: string;
  isAdmin?: boolean;
  isSoftware?: boolean;
};

/**
 * May this requester stop this task? The local rule, against the stamped row.
 *
 * Exported because the pin for it belongs beside the rule rather than behind a
 * transport double: what must not regress is the DECISION, and a test that can
 * only reach it through a cancel that also has to be delivered is a test about
 * two things.
 */
export function mayRequesterCancelA2aTask(params: {
  task: { requesterDeviceId?: string; requesterConnId?: string };
  requester?: A2aCancelRequester;
}): boolean {
  const requester = params.requester;
  if (!requester) {
    // No requester means no connection behind the call: the platform's own
    // paths, which are not a second person.
    return true;
  }
  if (requester.isSoftware) {
    return false;
  }
  if (requester.isAdmin) {
    return true;
  }
  const ownerDeviceId = params.task.requesterDeviceId;
  const ownerConnId = params.task.requesterConnId;
  if (!ownerDeviceId && !ownerConnId) {
    // Nothing was recorded, so there is nobody to be a second device to. The
    // local rule answers the same way for a run with no owner, and a row from
    // before the columns existed is exactly that case.
    return true;
  }
  if (ownerDeviceId && requester.deviceId && ownerDeviceId === requester.deviceId) {
    return true;
  }
  if (ownerConnId && requester.connId && ownerConnId === requester.connId) {
    return true;
  }
  return false;
}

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
  /** Who asked. Absent means the platform itself, which is not a second device. */
  requester?: A2aCancelRequester;
  /** The bound transport by default; a test passes its own. */
  transport?: A2aTransport | null;
  now?: () => number;
}): Promise<A2aCancelSummary> {
  const now = params.now ?? Date.now;
  const summary: A2aCancelSummary = { requested: 0, settled: 0, unreachable: 0, notYours: 0 };
  // The chat's own conversations, and only the ones it OWNS as client: a
  // hosted conversation is the other instance's to cancel, and a revoked or
  // deleted one has nothing running.
  const contexts = listA2aContextsForSession(params.sessionKey).filter(
    (context) => context.state === "active" && context.role === "client",
  );
  if (contexts.length > 0) {
    // STOP ALSO MEANS "AND I AM NOT WAITING FOR A LATE ONE". Both doors that
    // stop a chat come through here (`chat.abort` and the stop command), so the
    // reply window closes in one place; the next send opens it again. It needs
    // no transport and no answer from the other instance, so it comes first.
    await closeA2aReplyWindow(params.sessionKey).catch((error: unknown) => {
      // Both callers fire this function and forget it, so nothing here may
      // reject: a window that could not be closed is said, and Stop goes on.
      log.warn(
        `evt=a2a_reply_window_close_failed detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    });
  }
  const transport = params.transport ?? getA2aTransport();
  if (!transport) {
    return summary;
  }
  for (const context of contexts) {
    for (const task of listA2aTasksForContext(context.contextKey)) {
      if (isTerminalA2aTaskState(task.state)) {
        continue;
      }
      // THE SAME QUESTION THE LOCAL ABORT ASKS, against the device recorded on
      // the row rather than against a run owner a remote turn does not have.
      // Asked BEFORE the network, so a requester who may not stop this exchange
      // cannot even make the other instance spend a request on it.
      if (!mayRequesterCancelA2aTask({ task, ...(params.requester ? { requester: params.requester } : {}) })) {
        summary.notYours += 1;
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
      await markA2aTaskCancelRequested({ taskKey: task.taskKey, contextKey: context.contextKey, now });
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
