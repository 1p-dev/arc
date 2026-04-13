/**
 * In-app operator channel adapter.
 *
 * The UI reads pending operator_requests rows directly and posts
 * replies via the `operator.respondToRequest` gateway method. The
 * inbound_claim hook never fires for in-app -- there is no channel-
 * native inbound. This adapter exists only so the registry lookup
 * `adapters.get("in-app")` is never undefined; every method is a
 * no-op.
 */

import type {
  AdapterInboundMatch,
  OperatorChannelReturnAdapter,
} from "./contract.js";

export const inAppAdapter: OperatorChannelReturnAdapter = {
  id: "in-app",
  enabled(): boolean {
    return true;
  },
  async onOutbound(): Promise<void> {
    // No-op: the DB row is the UI surface.
  },
  async onInbound(): Promise<AdapterInboundMatch> {
    // Never called in practice -- inbound_claim is a channel-plugin
    // hook. Returning unmatched is defensive.
    return { matched: false };
  },
  async onCancel(): Promise<void> {
    // No-op: the UI observes the row's status via domain events.
  },
};
