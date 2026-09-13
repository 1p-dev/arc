/**
 * Does a flow OWN this inbound message?
 *
 * A trigger subscription declares `handling`:
 *
 *   "observe"  (default, and what every existing subscription does): the flow
 *              runs on the message and the agent still gets its turn.
 *   "handle":  the flow owns the message. It runs exactly as it does now, but
 *              no agent turn is made and no per-sender chat is created.
 *
 * This module answers the ownership question and nothing else. It is a
 * DECISION, not a run: it is evaluated inside the synchronous `inbound_claim`
 * step, before any dispatch, and it fires nothing. The flow itself is still
 * started by the ordinary `message_received` path, which is why a claiming
 * hook keeps the observer fan-out alive (`notifyObservers`). Running the flow
 * here as well would run it twice.
 *
 * The match test is `channelEventMatches` -- the same matcher the dispatcher
 * uses -- over the same canonicalised message `buildChannelMessageTriggerInput`
 * produces. Two matchers would drift, and a claim that does not match what
 * later fires is the worst of both: the agent stays silent and no flow runs.
 *
 * If two subscriptions match and any one of them handles, the message is
 * claimed. The observing ones still run; they simply do not get an agent turn
 * alongside them.
 */

import { getAllFlowTriggerSubscriptions } from "../list.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { buildChannelMessageTriggerInput, channelEventMatches } from "./trigger-matching.js";

export type FlowInboundHandling = "observe" | "handle";

export const DEFAULT_FLOW_INBOUND_HANDLING: FlowInboundHandling = "observe";

export function parseFlowInboundHandling(value: unknown): FlowInboundHandling | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalised = value.trim().toLowerCase();
  return normalised === "observe" || normalised === "handle" ? normalised : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * The subscription's declared handling.
 *
 * Manifest rows reach the registry in two shapes -- the row itself, and a row
 * wrapped in its own `declaration` key -- exactly as the schedule readers in
 * `trigger-registry.ts` already allow for, so both are read here. Anything
 * unrecognised is "observe", which is today's behaviour: a typo must never
 * silence an agent.
 */
export function flowTriggerInboundHandling(subscription: {
  declaration?: Record<string, unknown>;
}): FlowInboundHandling {
  const row = subscription.declaration;
  if (!isPlainObject(row)) {
    return DEFAULT_FLOW_INBOUND_HANDLING;
  }
  const nested = isPlainObject(row.declaration) ? row.declaration : undefined;
  return (
    parseFlowInboundHandling(row.handling) ??
    (nested ? parseFlowInboundHandling(nested.handling) : undefined) ??
    DEFAULT_FLOW_INBOUND_HANDLING
  );
}

export type FlowInboundClaim = {
  subscriptionId: string;
  flowName: string;
  workspaceId: string;
};

/**
 * The first active handling subscription that matches, or null.
 *
 * `rawMessage` is a normalised inbound record -- what
 * `normaliseMessageReceivedEvent` returns. It is canonicalised here through
 * the same builder the dispatcher uses so header enrichment (an email's
 * Subject/From/Auth block) is visible to the filters on both paths.
 */
export async function resolveInboundFlowClaim(
  rawMessage: Record<string, unknown>,
  options?: { subscriptions?: FlowTriggerSubscription[] },
): Promise<FlowInboundClaim | null> {
  const subscriptions = options?.subscriptions ?? (await getAllFlowTriggerSubscriptions());
  const handlers = subscriptions.filter(
    (subscription) =>
      subscription.state === "active" &&
      subscription.type === "event" &&
      flowTriggerInboundHandling(subscription) === "handle",
  );
  if (handlers.length === 0) {
    return null;
  }
  const { message } = buildChannelMessageTriggerInput(rawMessage);
  for (const subscription of handlers) {
    if (channelEventMatches(subscription, message)) {
      return {
        subscriptionId: subscription.id,
        flowName: subscription.flowName,
        workspaceId: subscription.workspaceId,
      };
    }
  }
  return null;
}
