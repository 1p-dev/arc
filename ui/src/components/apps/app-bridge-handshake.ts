/**
 * The handshake that hands an app's frame its port, and the only place that decides whether to. Pure but for
 * `connectApp`, which makes the channel.
 *
 * An app's document speaks first with a window message, `ready` (`app-frame-protocol.ts`). Window messages can come
 * from any window, and a frame can navigate itself to a document that was never the app, so the host accepts one only
 * when ALL of these hold:
 *
 * - `event.source` is this host's own frame window (no other window or frame);
 * - `event.origin` is `"null"`: the app's document is opaque. Any other origin means the frame lost its sandbox
 *   (it is the UI's own origin, or a real one), and the answer is to tear the frame down, never to talk to it;
 * - it carries this frame's instance id, which only the document the runtime served for that instance holds (the
 *   runtime writes it into the head);
 * - it is the first `ready` for this load of the frame. A second one is refused and the frame torn down: the app
 *   already holds a port, so something in the frame is asking for another.
 *
 * The port goes back with `targetOrigin "*"`, because an opaque origin cannot be named; the checks above are what
 * limit who gets it. After that everything runs over the port, which a document the frame navigates to later never
 * receives: `AppFrame` closes it when the frame loads a second time.
 */

import { APP_CONNECTED, APP_READY } from "./app-frame-protocol";

export type ReadyEventLike = { source: unknown; origin: string; data: unknown };

export type ReadyVerdict =
  | { kind: "accept" }
  | { kind: "ignore" }
  /** The frame is not opaque, or asked for a second port: the host closes it and says so. */
  | { kind: "refuse"; reason: "lost-sandbox" | "second-ready" };

export function judgeReady(input: {
  event: ReadyEventLike;
  frameWindow: unknown;
  instanceId: string;
  /** A `ready` was already accepted for this load of the frame. */
  accepted: boolean;
}): ReadyVerdict {
  const { event, frameWindow, instanceId, accepted } = input;
  if (!frameWindow || event.source !== frameWindow) {
    return { kind: "ignore" };
  }
  const data = event.data as { type?: unknown; instanceId?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== APP_READY) {
    return { kind: "ignore" };
  }
  if (event.origin !== "null") {
    return { kind: "refuse", reason: "lost-sandbox" };
  }
  if (typeof instanceId !== "string" || instanceId.length === 0 || data.instanceId !== instanceId) {
    return { kind: "ignore" };
  }
  if (accepted) {
    return { kind: "refuse", reason: "second-ready" };
  }
  return { kind: "accept" };
}

/** Makes the channel, gives the frame one end and keeps the other. */
export function connectApp(frameWindow: Window, instanceId: string): MessagePort {
  const channel = new MessageChannel();
  frameWindow.postMessage({ type: APP_CONNECTED, instanceId }, "*", [channel.port2]);
  return channel.port1;
}
