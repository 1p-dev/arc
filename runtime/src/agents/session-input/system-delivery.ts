import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import type { DeliverSessionInputParams, DeliverSessionInputResult } from "./types.js";

let sessionInputRuntime: PluginRuntime["sessionInput"] | undefined;

function getSessionInputRuntime(): PluginRuntime["sessionInput"] {
  sessionInputRuntime ??= createPluginRuntime({
    allowGatewaySessionInputBinding: true,
  }).sessionInput;
  return sessionInputRuntime;
}

/**
 * Deliver any input through the runtime's durable per-session queue, from code
 * that runs inside the gateway: the way the teammate tool delivers a message.
 */
export async function deliverGatewaySessionInput(
  params: DeliverSessionInputParams,
): Promise<DeliverSessionInputResult> {
  return await getSessionInputRuntime().deliver(params);
}

/**
 * Deliver a typed internal turn through the runtime's durable per-session queue.
 * This is the shared replacement for session-scoped Sentry wakes.
 */
export async function deliverSystemSessionInput(params: DeliverSessionInputParams): Promise<DeliverSessionInputResult> {
  if (params.input.kind !== "system") {
    throw new Error("deliverSystemSessionInput requires a system input");
  }
  return await deliverGatewaySessionInput(params);
}
