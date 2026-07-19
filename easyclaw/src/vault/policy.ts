import { evaluateResourceAccess } from "../access-control/evaluator.js";
import type { ResourceAccessGrant } from "../access-control/types.js";
import type { VaultAction, VaultAuthorizationContext, VaultGrant } from "./types.js";

type VaultPolicyOptions = {
  now?: number;
  itemProjectId?: string;
};

export function vaultPrincipalMatches(
  principal: Pick<VaultGrant, "principalType" | "principalId" | "projectId">,
  context: VaultAuthorizationContext,
): boolean {
  switch (principal.principalType) {
    case "operator":
      return (
        context.principalType === "operator" &&
        (!principal.principalId || principal.principalId === context.principalId)
      );
    case "main-agent":
      return context.principalType === "agent" && context.mainAgent === true;
    case "agent":
      return (
        context.principalType === "agent" &&
        Boolean(principal.principalId) &&
        principal.principalId === (context.agentId ?? context.principalId)
      );
    case "project":
      return Boolean(principal.principalId) && principal.principalId === context.projectId;
    case "trusted-agents":
      return (
        context.principalType === "agent" &&
        context.sandboxed !== true &&
        context.passthrough !== true
      );
    case "integration":
      return (
        context.principalType === "integration" &&
        Boolean(principal.principalId) &&
        (principal.principalId === context.principalId ||
          principal.principalId === context.consumer)
      );
  }
}

/** The gateway-side policy boundary. Tool prompts and opaque IDs never authorize access. */
export function authorizeVaultAction(
  grants: readonly VaultGrant[],
  action: VaultAction,
  context: VaultAuthorizationContext,
  options: VaultPolicyOptions = {},
): boolean {
  if (
    context.principalType === "agent" &&
    (context.sandboxed === true || context.passthrough === true)
  ) {
    return false;
  }

  if (context.principalType === "operator" || context.operator === true) {
    return true;
  }
  if (context.principalType === "agent" && context.mainAgent === true && action === "discover") {
    return true;
  }

  // Integration principals are server-side consumers. They can use material but
  // cannot turn their grant into a discovery or model-readable surface.
  if (context.principalType === "integration" && action !== "use") {
    return false;
  }

  const resourceGrants: Array<
    ResourceAccessGrant<VaultAction, "vault-item", VaultGrant["principalType"]>
  > = grants.map((grant) => ({
    id: grant.id,
    resource: { kind: "vault-item", id: grant.itemId },
    principal: {
      type: grant.principalType,
      id: grant.principalId,
      projectId: grant.projectId,
    },
    effect: grant.effect,
    actions: grant.actions,
    createdAt: grant.createdAt,
    expiresAt: grant.expiresAt,
  }));
  return evaluateResourceAccess(resourceGrants, action, context, {
    now: options.now,
    principalMatches: (principal, candidate) =>
      vaultPrincipalMatches(
        {
          principalType: principal.type,
          principalId: principal.id,
          projectId: principal.projectId,
        },
        candidate as VaultAuthorizationContext,
      ),
  }).allowed;
}
