import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PushService } from "./service.js";

/**
 * The gateway's one phone-notification service, for the callers that cannot be
 * handed it: the `push.*` request handlers and the operator channel's adapter.
 *
 * On a process-wide slot, as every piece of state a second module graph could
 * re-evaluate is: the operator channel is read from the plugin graph as well as
 * the runtime's. Empty until the gateway starts one (`gateway/server-push.ts`),
 * and a caller that finds it empty answers "unavailable" and never builds one.
 */
const slot = resolveGlobalSingleton<{ service: PushService | null }>(Symbol.for("player-one.push.service"), () => ({
  service: null,
}));

export function setProcessPushService(service: PushService | null): void {
  slot.service = service;
}

export function peekProcessPushService(): PushService | null {
  return slot.service;
}
