import type { GatewayClient } from "./client";

/**
 * Permission requests: an agent asks the operator for more access, for itself
 * or for another agent (a sandboxed agent's owner asks on its behalf), and the
 * operator answers on a card (planning/exec-approvals/agent-permission-modes.md,
 * section 9). Approving applies the whole change at once; saying no changes
 * nothing. Both gateway methods are admin-scoped: no agent tool reaches them.
 */

export type PermissionRequestDecision = "approve" | "deny";

export type PermissionRequestChange =
  | { kind: "mode"; mode: string }
  | { kind: "tools"; group?: string; allow: string[]; deny: string[] }
  | { kind: "workspaces"; share: string[]; unshare: string[] };

export type PermissionRequestSummary = {
  id: string;
  status: "pending" | "approved" | "denied" | "expired";
  requesterId: string;
  targetId: string;
  question: string;
  asked: string;
  change: PermissionRequestChange;
  reason?: string;
  sessionKey?: string;
  createdAtMs: number;
  expiresAtMs: number;
};

export async function resolvePermissionRequest(
  gateway: GatewayClient,
  id: string,
  decision: PermissionRequestDecision,
): Promise<PermissionRequestSummary> {
  const response = await gateway.request("permission.request.resolve", { id, decision });
  if (!response.ok) {
    throw new Error(response.error?.message ?? "Could not answer the request.");
  }
  return (response.payload as { request: PermissionRequestSummary }).request;
}

export async function listPermissionRequests(gateway: GatewayClient): Promise<PermissionRequestSummary[]> {
  const response = await gateway.request("permission.request.list", {});
  if (!response.ok) {
    throw new Error(response.error?.message ?? "Could not read the requests.");
  }
  return (response.payload as { requests?: PermissionRequestSummary[] }).requests ?? [];
}
