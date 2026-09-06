import { isDualRoleMethod, isNodeRoleMethod } from "./method-scopes.js";

export const GATEWAY_ROLES = ["operator", "node"] as const;

export type GatewayRole = (typeof GATEWAY_ROLES)[number];

export function parseGatewayRole(roleRaw: unknown): GatewayRole | null {
  if (roleRaw === "operator" || roleRaw === "node") {
    return roleRaw;
  }
  return null;
}

export function roleCanSkipDeviceIdentity(role: GatewayRole, sharedAuthOk: boolean): boolean {
  return role === "operator" && sharedAuthOk;
}

export function isRoleAuthorizedForMethod(role: GatewayRole, method: string): boolean {
  // Checked first: a shared method is neither node-only nor operator-only, and
  // both of the tests below would refuse one of the two roles.
  if (isDualRoleMethod(method)) {
    return true;
  }
  if (isNodeRoleMethod(method)) {
    return role === "node";
  }
  return role === "operator";
}
