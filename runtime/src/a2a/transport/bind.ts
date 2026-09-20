/**
 * The one function the lane that owns the native side calls to make remote
 * dispatch real in this process.
 *
 * TWO FACTS, AND THEY ARE SEPARATE ON PURPOSE. `contract.ts`'s
 * `A2A_REMOTE_DISPATCH_AVAILABLE` is the compile-time statement that the
 * feature exists; the binding below is the runtime fact that something in THIS
 * process can carry the work. `dispatch/remote-execution.ts` asks both, so
 * `no_transport` stays truthful while only one of them has landed. This lane
 * does not flip the constant, deliberately: a roster that claimed a capability
 * before the native side could complete a turn would be lying about what it can
 * do.
 *
 * IDEMPOTENT, because an in-process gateway restart runs the registration path
 * again and a second transport would be a second card cache.
 */

import { createA2aSdkTransport, forgetA2aPeerCard, type A2aSdkTransportDeps } from "./client.js";
import { getA2aTransport, setA2aTransport, type A2aTransport } from "./types.js";

let bound: A2aTransport | null = null;

/**
 * Bind the SDK-backed transport, and answer the one that is bound.
 *
 * Passing `deps` rebinds, which is what a test wants and what the native lane
 * wants when it has a durable source for the causal chain to hand over.
 */
export function bindA2aSdkTransport(deps?: A2aSdkTransportDeps): A2aTransport {
  if (bound && !deps && getA2aTransport() === bound) {
    return bound;
  }
  bound = createA2aSdkTransport(deps ?? {});
  setA2aTransport(bound);
  return bound;
}

/** Unbind and forget every cached card. For a test, and for a clean shutdown. */
export function unbindA2aSdkTransport(): void {
  if (getA2aTransport() === bound) {
    setA2aTransport(null);
  }
  bound = null;
  forgetA2aPeerCard();
}
