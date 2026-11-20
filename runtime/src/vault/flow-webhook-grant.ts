/**
 * Whether a request for a flow webhook's grant may stand: the decision the Vault
 * service makes when the request is raised and again when the operator approves
 * it, since the flow may have changed in between. Pure: the facts about the flow
 * come in through a lookup the gateway registers, because the Vault sits under
 * provider-auth in the module graph and anything it imports lands in every
 * provider fork (the same reason as `registerVaultApprovalEmitters`).
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { FlowWebhookPrincipal } from "./flow-webhook-principal.js";
import type { VaultAction } from "./types.js";

/** What the Vault needs to know about one flow webhook, read from its flow. */
export type FlowWebhookFacts = {
  /** The project the webhook asks the Vault in; undefined when its workspace belongs to more than one. */
  projectId: string | undefined;
  /**
   * The items the trigger's `signingSecretRef` names: one, unless the flow
   * declares the trigger twice. As the flow wrote them, or as the Vault holds
   * them now: the Vault service resolves each through the redirects a merge of
   * duplicate items leaves before comparing.
   */
  signingItemIds: readonly string[];
};

/** The webhook trigger of that name on that flow in that workspace, or null when there is none. */
export type FlowWebhookLookup = (principal: FlowWebhookPrincipal) => Promise<FlowWebhookFacts | null>;

export type FlowWebhookGrantRefusal =
  | "flow_webhook_use_only"
  | "flow_webhook_not_found"
  | "flow_webhook_not_signed"
  | "flow_webhook_project_ambiguous"
  | "flow_webhook_project_mismatch"
  | "flow_webhook_item_mismatch";

export type FlowWebhookGrantCheck = { ok: true } | { ok: false; reason: FlowWebhookGrantRefusal; detail: string };

/**
 * A webhook may be granted `use` of the one item its trigger verifies with, in
 * the project it asks in, and nothing else. The item check ties the grant to the
 * secret the trigger itself declares, so the ingress and the grant agree on one
 * item. It does not stop an agent naming an item: the agent writes the flow, so
 * it can declare `signingSecretRef` as any item id it knows and pass this check.
 * The operator's approval on the card, which names the item, is what decides
 * whether that webhook gets it.
 */
export function checkFlowWebhookGrant(input: {
  facts: FlowWebhookFacts | null;
  itemId: string;
  projectId: string | undefined;
  effect: "allow" | "deny";
  actions: readonly VaultAction[];
}): FlowWebhookGrantCheck {
  if (input.effect !== "allow" || input.actions.length === 0 || input.actions.some((action) => action !== "use")) {
    return refuse("flow_webhook_use_only", "a flow webhook is granted use only: it verifies signatures with the item");
  }
  const { facts } = input;
  if (!facts) {
    return refuse("flow_webhook_not_found", "no webhook trigger of that name on that flow in that workspace");
  }
  if (facts.signingItemIds.length === 0) {
    return refuse("flow_webhook_not_signed", "the trigger declares no Vault signingSecretRef");
  }
  if (!facts.projectId) {
    return refuse("flow_webhook_project_ambiguous", "the webhook's workspace belongs to more than one project");
  }
  if (input.projectId !== facts.projectId) {
    return refuse("flow_webhook_project_mismatch", `the webhook asks the Vault in project ${facts.projectId}`);
  }
  if (!facts.signingItemIds.includes(input.itemId)) {
    return refuse("flow_webhook_item_mismatch", "the trigger's signingSecretRef names a different item");
  }
  return { ok: true };
}

function refuse(reason: FlowWebhookGrantRefusal, detail: string): FlowWebhookGrantCheck {
  return { ok: false, reason, detail };
}

/** On `globalThis`, as the approval emitters are: the plugin loader may compile core into its own registry. */
const registry = resolveGlobalSingleton<{ current?: FlowWebhookLookup }>(
  Symbol.for("player-one.vault.flowWebhookLookup"),
  () => ({}),
);

/** Install the gateway's lookup. Returns an unregister function. */
export function registerVaultFlowWebhookLookup(next: FlowWebhookLookup): () => void {
  registry.current = next;
  return () => {
    if (registry.current === next) {
      registry.current = undefined;
    }
  };
}

/** The registered lookup, or undefined where no gateway registered one (a provider fork has no flows). */
export function registeredFlowWebhookLookup(): FlowWebhookLookup | undefined {
  return registry.current;
}
