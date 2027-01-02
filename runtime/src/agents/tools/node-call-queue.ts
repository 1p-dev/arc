/**
 * One call at a time to one node, for the tools that drive something a person is looking at: their own browser
 * (`browser-tool.node-queue.ts`) and a Sidekick computer's windows (`nodes-tool.ts`).
 *
 * A call to a node waits its turn behind the calls already queued for it; calls to other nodes are not slowed. A
 * call that would wait longer than its clock's `maxWaitMs` is not sent and says so in the words its tool gives,
 * so a stuck head of the queue costs the callers behind it a clear refusal and not a hang, and a stopped chat's
 * queued call is at worst sent late, never sent after the limit.
 */

import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";

export type NodeQueueClock = { now: () => number; maxWaitMs: number };
export type NodeQueueCallOptions = { sessionKey?: string; clearsFailure?: boolean };
export type NodeQueueWaitInfo = { otherChat: boolean; sameChat: boolean; lastFailure?: unknown };

type NodeState = { pending: number; holderChat?: string; lastFailure?: unknown };

/** A queue of its own, refusing a call that waited too long with `busy`, given the whole seconds it waited. */
export function createNodeCallQueue(busy: (waitedSeconds: number, info: NodeQueueWaitInfo) => string) {
  const queue = new KeyedAsyncQueue();
  const states = new Map<string, NodeState>();
  return function runOnNode<T>(
    nodeId: string,
    task: () => Promise<T>,
    clock: NodeQueueClock,
    options?: NodeQueueCallOptions,
  ): Promise<T> {
    const queuedAt = clock.now();
    const chat = options?.sessionKey?.trim() || undefined;
    const node = states.get(nodeId) ?? { pending: 0 };
    states.set(nodeId, node);
    node.pending += 1;
    const done = () => {
      if (--node.pending === 0) {
        states.delete(nodeId);
      }
    };
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let started = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const clearTimer = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      const failBusy = (waitedMs: number) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimer();
        const otherChat = Boolean(chat && node.holderChat && node.holderChat !== chat);
        const sameChat = Boolean(chat && node.holderChat && node.holderChat === chat);
        reject(new Error(busy(Math.round(waitedMs / 1000), { otherChat, sameChat, lastFailure: node.lastFailure })));
      };

      if (Number.isFinite(clock.maxWaitMs) && clock.maxWaitMs >= 0) {
        timer = setTimeout(() => {
          if (!started) {
            failBusy(Math.max(clock.now() - queuedAt, clock.maxWaitMs));
          }
        }, clock.maxWaitMs);
      }

      void queue.enqueue(nodeId, async () => {
        clearTimer();
        if (settled) {
          done();
          return;
        }
        const waited = clock.now() - queuedAt;
        if (waited > clock.maxWaitMs) {
          failBusy(waited);
          done();
          return;
        }
        started = true;
        node.holderChat = chat;
        try {
          const result = await task();
          if (options?.clearsFailure !== false) {
            node.lastFailure = undefined;
          }
          if (!settled) {
            settled = true;
            resolve(result);
          }
        } catch (err) {
          node.lastFailure = err;
          if (!settled) {
            settled = true;
            reject(err);
          }
        } finally {
          done();
        }
      });
    });
  };
}
