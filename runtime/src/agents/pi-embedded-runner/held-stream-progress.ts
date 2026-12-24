/**
 * How a wrapper that holds a stream's first events back tells the deadlines outside it that they arrived.
 *
 * The retry wrappers keep `start` and `thinking_start` until real content comes, so that a request which fails before
 * then can be sent again unseen. The deadlines sit outside them (`provider-first-content-timeout.ts`) and would read a
 * model that is thinking as a request nobody answered. The listener travels on the call's stream options, so it is that
 * one call's; the key is a symbol, which no provider SDK serializes.
 */

import type { AssistantMessageEvent } from "@earendil-works/pi-ai";

const HELD_EVENT_LISTENER = Symbol.for("player-one.streamHeldEventListener");

type HeldEventListener = (event: AssistantMessageEvent) => void;

export function withHeldEventListener<T extends object | undefined>(options: T, listener: HeldEventListener): T {
  return { ...options, [HELD_EVENT_LISTENER]: listener } as T;
}

/** Report an event that is being held back. Never throws: a listener must not break the stream. */
export function reportHeldEvent(options: unknown, event: AssistantMessageEvent): void {
  const listener = (options as Record<symbol, unknown> | undefined)?.[HELD_EVENT_LISTENER];
  if (typeof listener !== "function") {
    return;
  }
  try {
    (listener as HeldEventListener)(event);
  } catch {
    // The deadlines are the listener's own business.
  }
}
