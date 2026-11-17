import { evaluateResourceAccess } from "../access-control/evaluator.js";
import type { ResourceAccessGrant } from "../access-control/types.js";
import type {
  VaultAction,
  VaultAuthorizationContext,
  VaultCapabilityGrant,
  VaultCapabilityId,
  VaultGrant,
} from "./types.js";

type VaultPolicyOptions = {
  now?: number;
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
      // A project's grant is for the project's agents. A harness gets only a
      // grant of its own: the operator said yes to this key for Claude Code,
      // and a project-wide share was never that.
      return (
        context.principalType !== "harness" &&
        Boolean(principal.principalId) &&
        principal.principalId === context.projectId
      );
    case "trusted-agents":
      return context.principalType === "agent" && context.sandboxed !== true && context.passthrough !== true;
    case "integration":
      return (
        context.principalType === "integration" &&
        Boolean(principal.principalId) &&
        (principal.principalId === context.principalId || principal.principalId === context.consumer)
      );
    case "harness":
      return (
        context.principalType === "harness" &&
        Boolean(principal.principalId) &&
        principal.principalId === context.principalId
      );
  }
}

/** The runtime-side policy boundary. Tool prompts and opaque IDs never authorize access. */
export function authorizeVaultAction(
  grants: readonly VaultGrant[],
  action: VaultAction,
  context: VaultAuthorizationContext,
  options: VaultPolicyOptions = {},
): boolean {
  if (context.principalType === "agent" && (context.sandboxed === true || context.passthrough === true)) {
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
  // A harness is handed a file and nothing else: it cannot read a note, manage,
  // share or delete. `discover` is the first step of a use request.
  if (context.principalType === "harness" && action !== "use" && action !== "discover") {
    return false;
  }

  const resourceGrants: Array<ResourceAccessGrant<VaultAction, "vault-item", VaultGrant["principalType"]>> = grants.map(
    (grant) => ({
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
    }),
  );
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

/**
 * Decide whether a principal holds one gateway capability.
 *
 * The same generic evaluator as an item, so a matching deny still beats every
 * matching allow and an expired or out-of-project grant still does not count.
 * What is deliberately missing is every shortcut `authorizeVaultAction` grants
 * above the evaluator: there is no operator bypass and no Main shortcut here,
 * because a capability is a behaviour an agent's own commands get, and nobody
 * -- Main included -- holds one without a grant an operator wrote. A sandboxed
 * or passthrough agent is refused before the grants are read at all, as it is
 * for an item.
 */
export function authorizeVaultCapability(
  grants: readonly VaultCapabilityGrant[],
  capabilityId: VaultCapabilityId,
  context: VaultAuthorizationContext,
  options: VaultPolicyOptions = {},
): boolean {
  if (context.principalType !== "agent" || context.sandboxed === true || context.passthrough === true) {
    return false;
  }

  const resourceGrants: Array<ResourceAccessGrant<"use", "capability", VaultGrant["principalType"]>> = grants
    .filter((grant) => grant.capabilityId === capabilityId)
    .map((grant) => ({
      id: grant.id,
      resource: { kind: "capability", id: grant.capabilityId },
      principal: {
        type: grant.principalType,
        id: grant.principalId,
        projectId: grant.projectId,
      },
      effect: grant.effect,
      actions: ["use"],
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
    }));
  return evaluateResourceAccess(resourceGrants, "use", context, {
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
