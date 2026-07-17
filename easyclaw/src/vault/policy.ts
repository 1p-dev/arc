import type { VaultAction, VaultAuthorizationContext, VaultGrant } from "./types.js";

type VaultPolicyOptions = {
  now?: number;
  itemProjectId?: string;
};

export function vaultPrincipalMatches(
  principal: Pick<VaultGrant, "principalType" | "principalId">,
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
  if (
    context.principalType === "agent" &&
    context.mainAgent === true &&
    (action === "discover" || action === "manage" || action === "share" || action === "delete")
  ) {
    return true;
  }

  // Trusted ordinary agents may discover encrypted item metadata. Secret use
  // and model-readable access still require an explicit matching grant.
  if (
    context.principalType === "agent" &&
    action === "discover" &&
    options.itemProjectId !== undefined &&
    options.itemProjectId === context.projectId
  ) {
    return true;
  }

  // Integration principals are server-side consumers. They can use material but
  // cannot turn their grant into a discovery or model-readable surface.
  if (context.principalType === "integration" && action !== "use") {
    return false;
  }

  const now = options.now ?? Date.now();
  return grants.some(
    (grant) =>
      (grant.expiresAt === undefined || grant.expiresAt > now) &&
      grant.actions.includes(action) &&
      vaultPrincipalMatches(grant, context),
  );
}
