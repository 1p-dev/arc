/**
 * What is owed to a person whose instance restarted while it was waiting.
 *
 * THE DEFECT THIS EXISTS FOR. `reconcileA2aExchange` had one production caller
 * and it lived inside the promise chain the send deliberately abandons
 * (`outbound.ts`, `void settled`). The whole of F5's recovery was therefore held
 * in memory, and an importer restart lost it: a chat that had reached "that
 * message has not been confirmed yet" kept saying it for ever, and a chat that
 * restarted DURING the host's turn -- the commoner window, because it is the
 * whole duration of a turn -- went back to F5's original sentence, the person's
 * message and nothing after it. `delivery-state.ts` states the rule that
 * breaks: an honest `pending` that nothing ever closes is its own kind of lie.
 * Found by the independent review of chunk C part 1 (K6).
 *
 * WHAT MAKES IT POSSIBLE IS ON THE ROW, NOT IN THE PROCESS. The row itself was
 * never the missing piece -- the peer's first frame is a task frame and
 * `absorbA2aInboundEvent` records it, so a row exists from the start of the
 * stream. What was missing was anything tying that row to the chat: the
 * notices are a sequence keyed on the message the person sent, so a sweep had a
 * task and nothing it could say about it. `send_idempotency_key`, stamped
 * write-once on that first frame, is the whole fix.
 *
 * CLIENT-ROLE CONVERSATIONS ONLY. A hosted conversation's task is the other
 * instance's work and its person is on the other side; there is nothing here to
 * chase and nobody here to tell.
 *
 * RECONCILE, OR SAY SO. With a transport bound the sweep asks the other
 * instance exactly what the live path asks, through the same
 * `reconcileA2aExchange`, and reports through the same `noteA2aDeliveryState`
 * door, so the chat reads as one sequence rather than as two conversations
 * about one message. With no transport bound it does NOT stay silent: it closes
 * the sequence with `unknown`, because "this instance restarted and cannot ask"
 * is a true thing to say and an unclosed `pending` is not.
 *
 * BOUNDED, AND OUT OF THE BOOT WINDOW. It waits on `waitForBootWindowToClear`
 * exactly as the durable wake ledger and the sandbox jail sweep do, takes the
 * oldest exchanges first and stops at a cap, so an instance that comes back
 * after a long outage pays a bounded cost rather than opening one stream per
 * abandoned exchange at the moment the box is busiest.
 *
 * REUSE. `listA2aGrants` / `listA2aContextsForGrant` / `listA2aTasksForContext`
 * (the stores), `reconcileA2aExchange` (the recovery), `noteA2aDeliveryState`
 * (the chat's own notice), `waitForBootWindowToClear` (the boot discipline),
 * `getA2aTransport` (the bound transport). New mechanism count: zero.
 */

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { waitForBootWindowToClear } from "../../infra/boot-window.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listA2aContextsForGrant } from "../store/contexts.js";
import { getA2aGrant, listA2aGrants } from "../store/grants.js";
import { getA2aPublishedAgent } from "../store/publications.js";
import { listA2aTasksForContext } from "../store/tasks.js";
import type { A2aContext, A2aTask } from "../store/types.js";
import { getA2aTransport, type A2aTransport } from "../transport/types.js";
import { noteA2aDeliveryState } from "./delivery-state.js";
import { reconcileA2aExchange } from "./reconcile.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * How many abandoned exchanges one boot will chase.
 *
 * Each is a `tasks/get` and possibly a `tasks/resubscribe` against another
 * instance, and a resubscribe holds one of that grant's four streaming slots
 * while it runs. An instance that was down for a week must not open an
 * unbounded number of them, so the sweep takes the oldest and leaves the rest:
 * those rows keep their non-terminal state and the next boot takes the next
 * batch. Deliberately small, because this is work nobody asked for.
 */
export const A2A_BOOT_SWEEP_MAX_TASKS = 16;

export type A2aBootSweepSummary = {
  /** Non-terminal tasks found on client-role conversations. */
  found: number;
  /** Exchanges reconciled against the other instance. */
  reconciled: number;
  /** Exchanges closed as `unknown` because nothing could ask. */
  unknown: number;
  /** Tasks with no send key, so no notice could name what they were about. */
  unkeyed: number;
  /** Tasks left for the next boot because the cap was reached. */
  deferred: number;
  /** Exchanges whose reconciliation threw. Never fatal. */
  failed: number;
};

/** Every non-terminal task on a client-role conversation, oldest touch first. */
function outstandingA2aExchanges(): Array<{ context: A2aContext; task: A2aTask }> {
  const outstanding: Array<{ context: A2aContext; task: A2aTask }> = [];
  for (const grant of listA2aGrants({ direction: A2A_OUTGOING_GRANT_DIRECTION })) {
    for (const context of listA2aContextsForGrant(grant.grantId)) {
      if (context.state !== "active" || context.role !== "client") {
        continue;
      }
      for (const task of listA2aTasksForContext(context.contextKey)) {
        if (!isTerminalA2aTaskState(task.state)) {
          outstanding.push({ context, task });
        }
      }
    }
  }
  return outstanding.toSorted((left, right) => left.task.updatedAtMs - right.task.updatedAtMs);
}

/** The publication's display name, so a notice names the agent a person knows. */
export function a2aPublishedAgentNameForGrant(grantId: string): string {
  const grant = getA2aGrant(grantId);
  const publication = grant ? getA2aPublishedAgent(grant.publicationId) : null;
  return publication?.displayName ?? publication?.hostAgentId ?? "the other instance";
}

export type A2aBootSweepDeps = {
  /** The bound transport by default. Null closes every exchange as `unknown`. */
  transport?: A2aTransport | null;
  reconcile?: typeof reconcileA2aExchange;
  note?: typeof noteA2aDeliveryState;
  maxTasks?: number;
  now?: () => number;
};

/**
 * Close every exchange this instance was still waiting on when it stopped.
 *
 * Never throws: a sweep that failed must not take a boot with it, so every arm
 * that could fail reports into the summary instead.
 */
export async function sweepA2aPendingExchanges(deps?: A2aBootSweepDeps): Promise<A2aBootSweepSummary> {
  const now = deps?.now ?? Date.now;
  const reconcile = deps?.reconcile ?? reconcileA2aExchange;
  const note = deps?.note ?? noteA2aDeliveryState;
  const maxTasks = deps?.maxTasks ?? A2A_BOOT_SWEEP_MAX_TASKS;
  const transport = deps?.transport === undefined ? getA2aTransport() : deps.transport;

  const outstanding = outstandingA2aExchanges();
  const summary: A2aBootSweepSummary = {
    found: outstanding.length,
    reconciled: 0,
    unknown: 0,
    unkeyed: 0,
    deferred: Math.max(0, outstanding.length - maxTasks),
    failed: 0,
  };

  for (const { context, task } of outstanding.slice(0, maxTasks)) {
    // NO KEY, NO NOTICE. The notices are a SEQUENCE keyed on the message the
    // person sent (`delivery-state.ts`), so a row written under a key the live
    // path never used would be a second conversation about the same message
    // rather than the next thing said about it. A row from before the column
    // existed simply has nothing to continue.
    if (!task.sendIdempotencyKey) {
      summary.unkeyed += 1;
      continue;
    }
    if (!transport) {
      // Honest, and it closes the sequence. A `pending` with nothing that could
      // ever settle it is the lie this sweep exists to stop telling.
      note({
        sessionKey: context.localSessionKey,
        idempotencyKey: task.sendIdempotencyKey,
        state: "unknown",
        detail: "this instance restarted while it was waiting and has no way to ask the other one",
      });
      summary.unknown += 1;
      continue;
    }
    try {
      const reconciled = await reconcile({
        context,
        peerTaskId: task.peerTaskId,
        // The sweep's own id, so it is never mistaken for one of the
        // conversation's messages in a log or a dedupe. Same shape the cancel
        // path uses, for the same reason.
        messageId: `sweep:${task.peerTaskId}`,
        transport,
        publishedAgentName: a2aPublishedAgentNameForGrant(context.grantId),
        now,
      });
      if (reconciled.state === "failed" || reconciled.state === "unknown") {
        note({
          sessionKey: context.localSessionKey,
          idempotencyKey: task.sendIdempotencyKey,
          state: reconciled.state,
          detail: reconciled.detail,
        });
      }
      summary.reconciled += 1;
    } catch (error) {
      // A RECONCILIATION THAT THREW IS `unknown`, NEVER `failed` -- the rule
      // `outbound.ts` applies on the live path, because the failure mode of
      // ASKING must not be the most alarming of the four states.
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`evt=a2a_boot_sweep_failed task=${task.taskKey} detail=${JSON.stringify(detail)}`);
      note({
        sessionKey: context.localSessionKey,
        idempotencyKey: task.sendIdempotencyKey,
        state: "unknown",
        detail: `asking the other instance about it failed: ${detail}`,
      });
      summary.failed += 1;
    }
  }
  return summary;
}

let sweepScheduled = false;

/** For a test that needs the next schedule to run again. */
export function resetA2aBootSweepForTests(): void {
  sweepScheduled = false;
}

/**
 * Schedule the sweep, after the boot window and never inside it.
 *
 * Scheduled rather than awaited, on the `scheduleDurableWakeReload` precedent:
 * nothing here is boot-critical, every step of it talks to another instance,
 * and a boot that waited on a peer's answer would be a boot a peer could hold.
 */
export function scheduleA2aPendingExchangeSweep(
  deps?: A2aBootSweepDeps & { waitForBootWindow?: () => Promise<unknown> },
): void {
  if (sweepScheduled) {
    return;
  }
  sweepScheduled = true;
  const wait = deps?.waitForBootWindow ?? (() => waitForBootWindowToClear());
  void (async () => {
    try {
      await wait();
      const summary = await sweepA2aPendingExchanges(deps);
      if (summary.found > 0) {
        log.info(
          `evt=a2a_boot_sweep found=${summary.found} reconciled=${summary.reconciled} unknown=${summary.unknown}` +
            ` unkeyed=${summary.unkeyed} deferred=${summary.deferred} failed=${summary.failed}`,
        );
      }
    } catch (error) {
      log.warn(
        `evt=a2a_boot_sweep_aborted detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    }
  })();
}
