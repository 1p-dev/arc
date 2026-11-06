import { randomUUID } from "node:crypto";

/**
 * A new ordinary chat's key: `agent:<agentId>:dashboard:<uuid>`. One builder,
 * lifted out of `gateway/server-methods/sessions.ts` so the sharing round's
 * member share chat (private-repo/1p/plans/shared-documents/ D11) is made with the same
 * shape `sessions.create` gives a chat the person opens.
 */
export function buildDashboardSessionKey(agentId: string): string {
  return `agent:${agentId}:dashboard:${randomUUID()}`;
}
