/**
 * The one integration an agent may ask the Vault for: the webhook of a flow in
 * its own workspace, so the flow can verify its signed deliveries. The ask is
 * only a request; the operator's approval writes the grant (D-79ebb4d1abc6,
 * "keep the approvals", Frank 2026-11-20). The principal is rebuilt from the
 * flow's own trigger, so the grant names exactly what the ingress asks as.
 */

import type { VaultToolContext } from "../../vault/access.js";
import {
  flowWebhookPrincipalId,
  flowWebhookProjectId,
  parseFlowWebhookPrincipalId,
} from "../../vault/flow-webhook-principal.js";

export type FlowWebhookTriggerLookup = (workspaceDir: string) => Promise<{
  workspaceId: string;
  /** The project the webhook asks the Vault in; undefined when the workspace has no single one. */
  projectId: string | undefined;
  /** The signed webhook triggers of the workspace's flows, by flow and trigger name. */
  triggers: Array<{ flowName: string; trigger: string }>;
} | null>;

export type FlowWebhookRecipient =
  | { ok: true; principalId: string; projectId: string }
  | { ok: false; reason: string; message: string };

const PRINCIPAL_SHAPE = "flow-webhook:<workspaceId>:<flowName>:<trigger>";

export async function resolveFlowWebhookRecipient(
  context: VaultToolContext,
  requested: string | undefined,
  lookup: FlowWebhookTriggerLookup = lookupWorkspaceWebhookTriggers,
): Promise<FlowWebhookRecipient> {
  const parsed = parseFlowWebhookPrincipalId(requested);
  if (!parsed) {
    return {
      ok: false,
      reason: "recipient_flow_webhook_invalid",
      message: `An integration recipient is a flow's webhook: principalId ${PRINCIPAL_SHAPE}, as flow_triggers_list shows it.`,
    };
  }
  const workspaceDir = typeof context.workspaceDir === "string" ? context.workspaceDir.trim() : "";
  const workspace = workspaceDir ? await lookup(workspaceDir) : null;
  if (!workspace || workspace.workspaceId !== parsed.workspaceId) {
    return {
      ok: false,
      reason: "flow_webhook_outside_workspace",
      message: "You can ask only for the webhook of a flow in your own workspace.",
    };
  }
  const trigger = workspace.triggers.find(
    (entry) => entry.flowName === parsed.flowName && entry.trigger === parsed.trigger,
  );
  if (!trigger) {
    return {
      ok: false,
      reason: "flow_webhook_not_found",
      message: `No signed webhook trigger "${parsed.trigger}" on a flow "${parsed.flowName}" in your workspace. Declare its signingSecretRef and build the flow first.`,
    };
  }
  if (!workspace.projectId) {
    return {
      ok: false,
      reason: "flow_webhook_project_ambiguous",
      message: "This workspace belongs to more than one project, so its webhook has no single project to be granted in.",
    };
  }
  return {
    ok: true,
    principalId: flowWebhookPrincipalId({ workspaceId: workspace.workspaceId, ...trigger }),
    projectId: workspace.projectId,
  };
}

async function lookupWorkspaceWebhookTriggers(workspaceDir: string) {
  // Loaded on use: the flow catalogue is heavy and only this one ask needs it.
  const [{ workspaceFindByLocalPath }, { getAllFlowTriggerSubscriptions }, { webhookSubscriptionName }] =
    await Promise.all([
      import("../../workspaces/manager.js"),
      import("../../flowdown/list.js"),
      import("../../flowdown/ingress/webhook-scope.js"),
    ]);
  const workspace = await workspaceFindByLocalPath(workspaceDir);
  if (!workspace) {
    return null;
  }
  const subscriptions = await getAllFlowTriggerSubscriptions({ workspaceId: workspace.id });
  let projectId: string | undefined;
  try {
    projectId = flowWebhookProjectId(workspace.id);
  } catch {
    projectId = undefined;
  }
  return {
    workspaceId: workspace.id,
    projectId,
    // Only a trigger that verifies a signature asks the Vault for anything.
    triggers: subscriptions.flatMap((sub) => {
      const trigger = webhookSubscriptionName(sub);
      return trigger && sub.declaration?.signingSecretRef !== undefined ? [{ flowName: sub.flowName, trigger }] : [];
    }),
  };
}
