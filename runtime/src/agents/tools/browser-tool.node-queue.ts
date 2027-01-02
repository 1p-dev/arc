/**
 * One call at a time to a person's own browser.
 *
 * The Sidekick extension serves one tab at a time, so two chats working in one Brave at once made each other's
 * `browser.proxy` calls time out ("node invoke timed out", 2026-11-14). A call to that node waits its turn
 * behind the calls already queued for it; calls to other nodes, and a chat's own calls (which are already one
 * after another), are not slowed. A call that would wait longer than `BROWSER_NODE_MAX_WAIT_MS` is not sent
 * and says so, so a stuck head of the queue costs the callers behind it a clear refusal and not a hang, and a
 * stopped chat's queued call is at worst sent late, never sent after the limit. The queue itself is
 * `node-call-queue.ts`, which a Sidekick computer's input calls share.
 */

import { isTakeoverRequiredError } from "./browser-tool.refusal.js";
import { createNodeCallQueue, type NodeQueueCallOptions, type NodeQueueClock } from "./node-call-queue.js";

/** The longest a call waits behind other calls to the same browser. */
export const BROWSER_NODE_MAX_WAIT_MS = 60_000;

const runOnNode = createNodeCallQueue((seconds, info) => {
  if (isTakeoverRequiredError(info.lastFailure)) {
    return (
      `This call waited ${seconds} seconds while an earlier call was still waiting for the person to allow access, ` +
      "so this call was not sent. Ask them to allow access before continuing."
    );
  }
  const blocker = info.otherChat
    ? "another chat's calls"
    : info.sameChat
      ? "earlier calls from this chat"
      : "earlier calls";
  return `The person's browser was busy with ${blocker} for ${seconds} seconds, so this call was not sent. Try again in a moment.`;
});

export async function runOnBrowserNode<T>(
  nodeId: string,
  task: () => Promise<T>,
  clock: NodeQueueClock = { now: Date.now, maxWaitMs: BROWSER_NODE_MAX_WAIT_MS },
  options?: NodeQueueCallOptions,
): Promise<T> {
  return await runOnNode(nodeId, task, clock, options);
}
