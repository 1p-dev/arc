/**
 * The poke an importer missed while it was down.
 *
 * WHY IT EXISTS. A host says "a reply is ready" with a POST, three tries over a
 * few minutes (`transport/late-reply-watch.ts`). An importer that was restarting
 * hears none of them, and a gateway that has just booted can hold its event
 * loop for minutes after it answers `/healthz`: observed between two instances,
 * every one of three pokes timed out against an importer that was perfectly
 * well. So once per boot, after the boot window, this instance asks for itself.
 *
 * ONE PULL PATH. It walks the conversations this instance opened as client and
 * hands each one with an unfinished exchange to `pullA2aLateReplies`, the same
 * function a poke reaches, so it meets the same brakes: the conversation must
 * still be active and its chat's reply window must still be open. That window
 * is what bounds it. An exchange nobody is waiting on any more is not chased,
 * however long the instance was down.
 *
 * IT SAYS NOTHING OF ITS OWN. What a pull finds is a reply, which lands in the
 * chat, or nothing. It writes no notice and keeps no key to write one under.
 *
 * BOUNDED, AND OUT OF THE BOOT WINDOW. It waits on `waitForBootWindowToClear`
 * as the durable wake ledger does, takes the conversations touched longest ago
 * first, one at a time, and stops at a cap.
 */

import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { waitForBootWindowToClear } from "../../infra/boot-window.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { listA2aContextsForGrant } from "../store/contexts.js";
import { listA2aGrants } from "../store/grants.js";
import { listA2aTasksForContext } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { pullA2aLateReplies, type A2aReplyPokeDeps } from "./reply-poke.js";
import { isTerminalA2aTaskState } from "./task-state.js";

const log = createSubsystemLogger("a2a-conversation");

/** How many conversations one boot will pull. Each pull may hold a stream open. */
export const A2A_BOOT_SWEEP_MAX_CONVERSATIONS = 16;

export type A2aBootSweepSummary = {
  /** Client conversations with an unfinished exchange. */
  found: number;
  /** Conversations a pull was started for. */
  pulled: number;
  /** Conversations a brake refused: the window had closed, or nothing was bound to ask with. */
  skipped: number;
  /** Conversations left for the next boot because the cap was reached. */
  deferred: number;
};

/** Every active client conversation with an unfinished exchange, longest untouched first. */
function conversationsWithUnfinishedExchanges(): A2aContext[] {
  const found: Array<{ context: A2aContext; touchedAtMs: number }> = [];
  for (const grant of listA2aGrants({ direction: A2A_OUTGOING_GRANT_DIRECTION })) {
    for (const context of listA2aContextsForGrant(grant.grantId)) {
      if (context.state !== "active" || context.role !== "client") {
        continue;
      }
      const unfinished = listA2aTasksForContext(context.contextKey).filter(
        (task) => !isTerminalA2aTaskState(task.state),
      );
      if (unfinished.length > 0) {
        found.push({ context, touchedAtMs: Math.min(...unfinished.map((task) => task.updatedAtMs)) });
      }
    }
  }
  return found.toSorted((left, right) => left.touchedAtMs - right.touchedAtMs).map((entry) => entry.context);
}

/** Pull what this instance was still waiting on when it stopped. Never throws. */
export async function sweepA2aPendingExchanges(
  deps?: A2aReplyPokeDeps & { maxConversations?: number },
): Promise<A2aBootSweepSummary> {
  const max = deps?.maxConversations ?? A2A_BOOT_SWEEP_MAX_CONVERSATIONS;
  const conversations = conversationsWithUnfinishedExchanges();
  const summary: A2aBootSweepSummary = {
    found: conversations.length,
    pulled: 0,
    skipped: 0,
    deferred: Math.max(0, conversations.length - max),
  };
  for (const context of conversations.slice(0, max)) {
    const { outcome, settled } = pullA2aLateReplies(context, deps);
    if (outcome === "pulled") {
      summary.pulled += 1;
      // One at a time: a pull holds one of the grant's streaming slots for as
      // long as the host watches, and a boot must not open sixteen of them.
      await settled;
    } else {
      summary.skipped += 1;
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
  deps?: A2aReplyPokeDeps & { maxConversations?: number; waitForBootWindow?: () => Promise<unknown> },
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
          `evt=a2a_boot_sweep found=${summary.found} pulled=${summary.pulled}` +
            ` skipped=${summary.skipped} deferred=${summary.deferred}`,
        );
      }
    } catch (error) {
      log.warn(
        `evt=a2a_boot_sweep_aborted detail=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
    }
  })();
}
