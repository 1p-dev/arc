import { randomUUID } from "node:crypto";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { FlowProvider } from "../store/provider-registry.js";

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

/**
 * The live grants, held on a global slot rather than at module scope.
 *
 * A grant is minted where the artifact is started and validated where its
 * HTTP callback lands. Through the seam this module is evaluated twice, and
 * the two halves are on opposite sides of that line today: the artifact runner
 * and the provider supervisor mint, the local bridge validates. Two maps means
 * every callback the artifact makes is answered 401 "grant is missing or
 * expired" against a grant that was minted seconds earlier and is perfectly
 * valid -- the artifact fails with an auth error nobody can reproduce by
 * looking at the grant.
 */
const PROVIDER_GRANTS_KEY = Symbol.for("player-one.flowdown.runtime.provider-grants");

function grantMap(): Map<string, FlowProviderGrant> {
  return resolveGlobalSingleton(PROVIDER_GRANTS_KEY, () => new Map<string, FlowProviderGrant>());
}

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
  grantMap().set(grant.id, grant);
  return grant;
}

export function revokeFlowProviderGrant(grantId: string): void {
  grantMap().delete(grantId);
}

export function validateFlowProviderGrant(params: {
  grantId: string;
  method: string;
  payload: Record<string, unknown>;
}): { ok: true; grant: FlowProviderGrant } | { ok: false; status: number; message: string } {
  cleanupExpiredFlowProviderGrants();
  const grant = grantMap().get(params.grantId);
  if (!grant) {
    return { ok: false, status: 401, message: "provider grant is missing or expired" };
  }
  if (Date.now() > grant.expiresAt) {
    grantMap().delete(grant.id);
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
  for (const [id, grant] of grantMap()) {
    if (grant.expiresAt <= now) {
      grantMap().delete(id);
    }
  }
}
