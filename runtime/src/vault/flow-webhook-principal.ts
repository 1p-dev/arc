/**
 * The Vault principal a signed flow webhook authorises as, and the project it
 * asks in. One owner, because of the Slack lesson (engram
 * `vault-ref-resolution-gaps`): a grant to a principal that differs at all from
 * the one the consumer asks as is a grant to nobody. The webhook ingress
 * resolves its signing secret with these, and an `oc_vault` request for that
 * grant is built with these, so the two cannot drift.
 */

import { DEFAULT_PROJECT_ID, listProjectsForEntity } from "../projects/store.js";

export const FLOW_WEBHOOK_PRINCIPAL_PREFIX = "flow-webhook:";

export type FlowWebhookPrincipal = {
  workspaceId: string;
  flowName: string;
  trigger: string;
};

export function flowWebhookPrincipalId(principal: FlowWebhookPrincipal): string {
  return `${FLOW_WEBHOOK_PRINCIPAL_PREFIX}${principal.workspaceId}:${principal.flowName}:${principal.trigger}`;
}

/**
 * `flow-webhook:<workspaceId>:<flowName>:<trigger>` back into its parts, or
 * null. A workspace id and a trigger name hold no colon, so the first and last
 * segments are fixed and whatever sits between them is the flow's name.
 */
export function parseFlowWebhookPrincipalId(value: string | undefined): FlowWebhookPrincipal | null {
  if (!value?.startsWith(FLOW_WEBHOOK_PRINCIPAL_PREFIX)) {
    return null;
  }
  const rest = value.slice(FLOW_WEBHOOK_PRINCIPAL_PREFIX.length);
  const first = rest.indexOf(":");
  const last = rest.lastIndexOf(":");
  if (first <= 0 || last <= first + 1 || last === rest.length - 1) {
    return null;
  }
  const principal = {
    workspaceId: rest.slice(0, first),
    flowName: rest.slice(first + 1, last),
    trigger: rest.slice(last + 1),
  };
  return Object.values(principal).every((part) => part.trim() === part) ? principal : null;
}

/**
 * The project a flow webhook asks the Vault in: its workspace's one project,
 * or the default project when the workspace belongs to none. A workspace in
 * several projects has no single answer, so it throws rather than guess.
 */
export function flowWebhookProjectId(workspaceId: string): string {
  const projects = listProjectsForEntity("workspace", workspaceId);
  if (projects.length > 1) {
    throw new Error("webhook_project_required");
  }
  return projects[0]?.id ?? DEFAULT_PROJECT_ID;
}
