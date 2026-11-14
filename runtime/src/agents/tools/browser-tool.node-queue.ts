/**
 * One call at a time to a person's own browser.
 *
 * The Sidekick extension serves one tab at a time, so two chats working in one Brave at once made each other's
 * `browser.proxy` calls time out ("node invoke timed out", 2026-11-14). A call to that node waits its turn
 * behind the calls already queued for it; calls to other nodes, and a chat's own calls (which are already one
 * after another), are not slowed. A call that would wait longer than `BROWSER_NODE_MAX_WAIT_MS` is not sent
 * and says so, so a stuck head of the queue costs the callers behind it a clear refusal and not a hang, and a
 * stopped chat's queued call is at worst sent late, never sent after the limit.
 */

import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";

/** The longest a call waits behind other calls to the same browser. */
export const BROWSER_NODE_MAX_WAIT_MS = 30_000;

const queue = new KeyedAsyncQueue();

export async function runOnBrowserNode<T>(
  nodeId: string,
  task: () => Promise<T>,
  clock: { now: () => number; maxWaitMs: number } = { now: Date.now, maxWaitMs: BROWSER_NODE_MAX_WAIT_MS },
): Promise<T> {
  const queuedAt = clock.now();
  return await queue.enqueue(nodeId, async () => {
    const waited = clock.now() - queuedAt;
    if (waited > clock.maxWaitMs) {
      throw new Error(
        `The person's browser was busy with another chat's calls for ${Math.round(waited / 1000)} seconds, ` +
          "so this call was not sent. Try again in a moment.",
      );
    }
    return await task();
  });
}
