export type AccessEffect = "allow" | "deny";

export interface AccessResourceRef<Kind extends string = string> {
  kind: Kind;
  id: string;
}

export interface AccessPrincipalRef<Type extends string = string> {
  type: Type;
  id?: string;
  /** Limits this principal to one project. Undefined means all projects. */
  projectId?: string;
}

export interface ResourceAccessContext<Type extends string = string> {
  principalType: Type;
  principalId: string;
  projectId?: string;
}

export interface ResourceAccessGrant<
  Action extends string = string,
  ResourceKind extends string = string,
  PrincipalType extends string = string,
> {
  id: string;
  resource: AccessResourceRef<ResourceKind>;
  principal: AccessPrincipalRef<PrincipalType>;
  effect: AccessEffect;
  actions: readonly Action[];
  createdAt: number;
  expiresAt?: number;
}

export interface ResourceAccessDecision<
  Action extends string = string,
  ResourceKind extends string = string,
  PrincipalType extends string = string,
> {
  allowed: boolean;
  effect: AccessEffect | "none";
  grant?: ResourceAccessGrant<Action, ResourceKind, PrincipalType>;
}
