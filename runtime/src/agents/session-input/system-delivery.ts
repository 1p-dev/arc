import { createPluginRuntime } from "../../plugins/runtime/index.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import type {
  CancelSessionInputParams,
  CancelSessionInputResult,
  DeliverSessionInputParams,
  DeliverSessionInputResult,
  SessionInputDeliveryStatusParams,
  SessionInputDeliveryStatusResult,
} from "./types.js";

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
 * Inspect whether a specific queued session input is pending, processing,
 * processed, dropped, or absent from the gateway's durable queue.
 */
export async function getSystemSessionInputDeliveryStatus(
  params: SessionInputDeliveryStatusParams,
): Promise<SessionInputDeliveryStatusResult> {
  return await getSessionInputRuntime().deliveryStatus(params);
}

/**
 * Cancel a queued or armed delivery in the gateway's durable session-input
 * queue before its turn starts.
 */
export async function cancelSystemSessionInput(params: CancelSessionInputParams): Promise<CancelSessionInputResult> {
  return await getSessionInputRuntime().cancel(params);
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
