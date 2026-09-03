import type { ResourceAccessContext, ResourceAccessDecision, ResourceAccessGrant } from "./types.js";

export interface ResourceAccessEvaluationOptions<
  PrincipalType extends string,
  ContextType extends string = PrincipalType,
> {
  now?: number;
  principalMatches: (
    principal: ResourceAccessGrant<string, string, PrincipalType>["principal"],
    context: ResourceAccessContext<ContextType>,
  ) => boolean;
}

/** Evaluate exact grants. A matching deny always wins over any matching allow. */
export function evaluateResourceAccess<
  Action extends string,
  ResourceKind extends string,
  PrincipalType extends string,
  ContextType extends string = PrincipalType,
>(
  grants: readonly ResourceAccessGrant<Action, ResourceKind, PrincipalType>[],
  action: Action,
  context: ResourceAccessContext<ContextType>,
  options: ResourceAccessEvaluationOptions<PrincipalType, ContextType>,
): ResourceAccessDecision<Action, ResourceKind, PrincipalType> {
  const now = options.now ?? Date.now();
  let allowed: ResourceAccessGrant<Action, ResourceKind, PrincipalType> | undefined;
  for (const grant of grants) {
    if (grant.expiresAt !== undefined && grant.expiresAt <= now) {
      continue;
    }
    if (!grant.actions.includes(action)) {
      continue;
    }
    if (grant.principal.projectId !== undefined && grant.principal.projectId !== context.projectId) {
      continue;
    }
    if (!options.principalMatches(grant.principal, context)) {
      continue;
    }
    if (grant.effect === "deny") {
      return { allowed: false, effect: "deny", grant };
    }
    allowed ??= grant;
  }
  return allowed ? { allowed: true, effect: "allow", grant: allowed } : { allowed: false, effect: "none" };
}
