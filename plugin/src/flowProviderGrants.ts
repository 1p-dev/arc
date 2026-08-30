import { randomUUID } from "node:crypto";
import type { FlowProvider } from "easy/plugin-sdk/easy-flowdown-tools";

export interface FlowProviderGrant {
  id: string;
  providerId: string;
  providerName: string;
  workspaceId: string;
  expiresAt: number;
  allowedMethods: Set<string>;
}

export interface CreateFlowProviderGrantOptions {
  allowedMethods?: readonly string[];
  expiresInMs?: number;
}

export const FLOW_PROVIDER_ALLOWED_METHODS = Object.freeze([
  "flow.events.emit",
  "flow.providerState.get",
  "flow.providerState.set",
  "flow.providerState.delete",
  "flow.provider.credentials.request",
  "flow.provider.credentials.use",
  "flow.provider.credentials.release",
]);

const grants = new Map<string, FlowProviderGrant>();

export function createFlowProviderGrant(
  provider: FlowProvider,
  options: CreateFlowProviderGrantOptions = {},
): FlowProviderGrant {
  cleanupExpiredFlowProviderGrants();
  const grant: FlowProviderGrant = {
    id: `provider_grant_${randomUUID().replace(/-/g, "")}`,
    providerId: provider.id,
    providerName: provider.name,
    workspaceId: provider.workspaceId,
    expiresAt: Date.now() + (options.expiresInMs ?? 60 * 60_000),
    allowedMethods: new Set(options.allowedMethods ?? FLOW_PROVIDER_ALLOWED_METHODS),
  };
  grants.set(grant.id, grant);
  return grant;
}

export function revokeFlowProviderGrant(grantId: string): void {
  grants.delete(grantId);
}

export function validateFlowProviderGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}): { ok: true; grant: FlowProviderGrant } | { ok: false; status: number; message: string } {
  cleanupExpiredFlowProviderGrants();
  const grant = grants.get(params.grantId);
  if (!grant) {
    return { ok: false, status: 401, message: "provider grant is missing or expired" };
  }
  if (Date.now() > grant.expiresAt) {
    grants.delete(grant.id);
    return { ok: false, status: 401, message: "provider grant expired" };
  }
  if (!grant.allowedMethods.has(params.method)) {
    return { ok: false, status: 403, message: `provider grant does not allow ${params.method}` };
  }
  const providerId = typeof params.payload.providerId === "string" ? params.payload.providerId : "";
  if (providerId !== grant.providerId) {
    return { ok: false, status: 403, message: "provider grant does not match provider" };
  }
  return { ok: true, grant };
}

function cleanupExpiredFlowProviderGrants(): void {
  const now = Date.now();
  for (const [id, grant] of grants) {
    if (grant.expiresAt <= now) grants.delete(id);
  }
}
