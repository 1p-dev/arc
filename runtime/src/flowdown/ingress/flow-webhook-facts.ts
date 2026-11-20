/**
 * What a flow webhook's Vault principal names, read from the flows themselves:
 * the project the webhook asks the Vault in and the items its trigger signs
 * with. The webhook ingress asks in this project, and the Vault service checks a
 * grant request against these facts (`vault/flow-webhook-grant.ts`), so the
 * request, the approval and the delivery all agree on one webhook.
 */

import { DEFAULT_PROJECT_ID, listProjectsForEntity } from "../../projects/store.js";
import type { FlowWebhookFacts } from "../../vault/flow-webhook-grant.js";
import { type FlowWebhookPrincipal, flowWebhookPrincipalId } from "../../vault/flow-webhook-principal.js";
import { getAllFlowTriggerSubscriptions } from "../list.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import {
  genericWebhookSubscriptionCanDispatch,
  webhookSigningVaultRef,
  webhookSubscriptionName,
} from "./webhook-scope.js";

/**
 * The project a flow webhook asks the Vault in: its workspace's one project, or
 * the default project when the workspace belongs to none. A workspace in several
 * projects has no single answer, so this says so rather than guess.
 */
export function flowWebhookProjectId(workspaceId: string): string | undefined {
  const projects = listProjectsForEntity("workspace", workspaceId);
  if (projects.length > 1) {
    return undefined;
  }
  return projects[0]?.id ?? DEFAULT_PROJECT_ID;
}

/**
 * The principal the ingress verifies this trigger's deliveries as, or null for
 * a trigger with no usable name, which no delivery to `/webhooks/<name>` can
 * reach. `flow_triggers_list` shows it, so an agent copies the exact spelling
 * instead of building it.
 */
export function flowWebhookPrincipalOf(subscription: FlowTriggerSubscription): string | null {
  return flowWebhookPrincipalId({
    workspaceId: subscription.workspaceId,
    flowName: subscription.flowName,
    trigger: webhookSubscriptionName(subscription),
  });
}

/**
 * The principal the agent can ask a grant for: set on a signed trigger the
 * generic route can fire, and on nothing else.
 */
export function signedFlowWebhookPrincipalOf(subscription: FlowTriggerSubscription): string | null {
  const trigger = webhookSubscriptionName(subscription);
  if (!trigger || !genericWebhookSubscriptionCanDispatch(subscription, trigger)) {
    return null;
  }
  return webhookSigningVaultRef(subscription.declaration?.signingSecretRef)
    ? flowWebhookPrincipalOf(subscription)
    : null;
}

/**
 * The webhook trigger the principal names, chosen exactly as the ingress
 * chooses the triggers a delivery to `/webhooks/<trigger>` may fire, or null
 * when the flow declares no such trigger. A paused trigger still counts: its
 * grant is wanted for when it runs again.
 */
export async function lookupFlowWebhookFacts(principal: FlowWebhookPrincipal): Promise<FlowWebhookFacts | null> {
  const subscriptions = (await getAllFlowTriggerSubscriptions({ workspaceId: principal.workspaceId })).filter(
    (subscription) =>
      subscription.workspaceId === principal.workspaceId &&
      subscription.flowName === principal.flowName &&
      genericWebhookSubscriptionCanDispatch(subscription, principal.trigger),
  );
  if (subscriptions.length === 0) {
    return null;
  }
  const signingItemIds = subscriptions.flatMap((subscription) => {
    const ref = webhookSigningVaultRef(subscription.declaration?.signingSecretRef);
    return ref ? [ref.id] : [];
  });
  return {
    projectId: flowWebhookProjectId(principal.workspaceId),
    signingItemIds: [...new Set(signingItemIds)],
  };
}
