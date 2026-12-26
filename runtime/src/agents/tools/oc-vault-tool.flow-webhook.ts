/**
 * The one integration an agent may ask the Vault for: the webhook of a flow in
 * a workspace it writes into, so the flow can verify its signed deliveries. The
 * ask is only a request; the operator's approval writes the grant
 * (D-79ebb4d1abc6, "keep the approvals", Frank 2026-11-20). This tool keeps an
 * agent to its own workspace, or in a project chat to that project's default
 * workspace, where its flows land (#598, #615), and puts the request in the
 * project the webhook asks in; the Vault service decides the rest (the trigger
 * exists, is signed with exactly the requested item, and gets `use` alone),
 * when the request is raised and again when it is approved
 * (`vault/flow-webhook-grant.ts`).
 */

import type { VaultToolContext } from "../../vault/access.js";
import { flowWebhookPrincipalId, parseFlowWebhookPrincipalId } from "../../vault/flow-webhook-principal.js";

/** A workspace by its directory, and the project its webhooks ask the Vault in (undefined when it has no single one). */
export type FlowWebhookWorkspaceLookup = (
  workspaceDir: string,
) => Promise<{ workspaceId: string; projectId: string | undefined } | null>;

export type FlowWebhookRecipient =
  | { ok: true; principalId: string; projectId: string }
  | { ok: false; reason: string; message: string };

const PRINCIPAL_SHAPE = "flow-webhook:<workspaceId>:<flowName>:<trigger>";

export async function resolveFlowWebhookRecipient(
  context: VaultToolContext,
  requested: string | undefined,
  lookup: FlowWebhookWorkspaceLookup = lookupAskerWorkspace,
): Promise<FlowWebhookRecipient> {
  const parsed = parseFlowWebhookPrincipalId(requested);
  if (!parsed) {
    return {
      ok: false,
      reason: "recipient_flow_webhook_invalid",
      message: `An integration recipient is a flow's webhook: principalId ${PRINCIPAL_SHAPE}, as flow_triggers_list shows it, with any : or % in a name written %3A or %25.`,
    };
  }
  const workspace = await askerWorkspaceWithId(parsed.workspaceId, context, lookup);
  if (!workspace) {
    return {
      ok: false,
      reason: "flow_webhook_outside_workspace",
      message: "You can ask only for the webhook of a flow in your own workspace, or in this chat's project workspace.",
    };
  }
  if (!workspace.projectId) {
    return {
      ok: false,
      reason: "flow_webhook_project_ambiguous",
      message:
        "This workspace belongs to more than one project, so its webhook has no single project to be granted in.",
    };
  }
  // Rebuilt from the parts, so the request names the spelling the ingress asks as.
  const principalId = flowWebhookPrincipalId(parsed);
  if (!principalId) {
    return { ok: false, reason: "recipient_flow_webhook_invalid", message: `principalId must be ${PRINCIPAL_SHAPE}.` };
  }
  return { ok: true, principalId, projectId: workspace.projectId };
}

/**
 * The workspace with this id among the ones the asker writes into: its own,
 * then the chat's project workspace. Null when it is neither.
 */
async function askerWorkspaceWithId(
  workspaceId: string,
  context: VaultToolContext,
  lookup: FlowWebhookWorkspaceLookup,
): Promise<{ workspaceId: string; projectId: string | undefined } | null> {
  const ownDir = trimmed(context.workspaceDir);
  const own = ownDir ? await lookup(ownDir) : null;
  if (own?.workspaceId === workspaceId) {
    return own;
  }
  // The project's workspace by its id, never by its folder: two rows can share one.
  if ((await chatProjectWorkspaceId(trimmed(context.sessionKey), trimmed(context.agentId))) !== workspaceId) {
    return null;
  }
  const { flowWebhookProjectId } = await import("../../flowdown/ingress/flow-webhook-facts.js");
  return { workspaceId, projectId: flowWebhookProjectId(workspaceId) };
}

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function chatProjectWorkspaceId(sessionKey: string, agentId: string): Promise<string | null> {
  if (!sessionKey || !agentId) {
    return null;
  }
  // Loaded on use, like the workspace catalogue below.
  const [{ resolveSessionProjectWorkspace }, { isAgentJailed }] = await Promise.all([
    import("../session-project-workspace.js"),
    import("../policy/local-resource-principal.js"),
  ]);
  // A jailed agent cannot write the project's workspace, so no flow there is its own.
  // The Vault's agent context refuses jailed agents first; this keeps the rule here too.
  return isAgentJailed(agentId, { sessionKey })
    ? null
    : (resolveSessionProjectWorkspace(sessionKey)?.workspaceId ?? null);
}

async function lookupAskerWorkspace(workspaceDir: string) {
  // Loaded on use: only this one ask needs the workspace catalogue.
  const [{ workspaceFindByLocalPath }, { flowWebhookProjectId }] = await Promise.all([
    import("../../workspaces/manager.js"),
    import("../../flowdown/ingress/flow-webhook-facts.js"),
  ]);
  const workspace = await workspaceFindByLocalPath(workspaceDir);
  return workspace ? { workspaceId: workspace.id, projectId: flowWebhookProjectId(workspace.id) } : null;
}
