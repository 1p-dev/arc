import { deliverSystemSessionInput as deliverSystemSessionInputImpl } from "./system-delivery.js";

type DeliverSystemSessionInput = typeof import("./system-delivery.js").deliverSystemSessionInput;

/**
 * Keep system delivery behind a real lazy chunk boundary. A transparent
 * re-export lets the bundler collapse this module into system-delivery, which
 * is also imported eagerly by other production paths.
 */
export function deliverSystemSessionInput(
  ...args: Parameters<DeliverSystemSessionInput>
): ReturnType<DeliverSystemSessionInput> {
  return deliverSystemSessionInputImpl(...args);
}
