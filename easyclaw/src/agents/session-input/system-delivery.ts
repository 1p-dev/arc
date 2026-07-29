import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "./types.js";

const sessionInputRuntime = createPluginRuntime({
  allowGatewaySessionInputBinding: true,
}).sessionInput;

/**
 * Deliver a typed internal turn through the gateway's durable per-session queue.
 * This is the shared replacement for session-scoped Sentry wakes.
 */
export async function deliverSystemSessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  if (params.input.kind !== "system") {
    throw new Error("deliverSystemSessionInput requires a system input");
  }
  return await sessionInputRuntime.deliver(params);
}
