import type { ByoBindingCheckInput } from "../byo-oauth/binding-check.js";
import type { CustomOAuthBundle } from "./bundle.js";
import {
  allowedMethodsForAccess,
  CUSTOM_OAUTH_BROKER_CONSUMER,
  CUSTOM_OAUTH_TOKEN_ENV_ALIAS,
  normalizeApiPathPrefix,
} from "./config.js";

/**
 * Validates that a Vault HTTP use binding matches the exact host, trailing-slash path
 * prefixes, HTTP methods (enforcing read-only vs read-write), redirect refusal, and
 * bearer injection pinned inside the projected item's own encrypted custom-OAuth bundle.
 */
export function customOAuthBindingAllowed(input: ByoBindingCheckInput, bundle: CustomOAuthBundle): boolean {
  const policy = input.binding.policy;
  if (
    input.session?.consumer !== CUSTOM_OAUTH_BROKER_CONSUMER ||
    input.context?.consumer !== CUSTOM_OAUTH_BROKER_CONSUMER ||
    policy?.protocol !== "http"
  ) {
    return false;
  }
  const proxy = policy.transport === "proxy";
  if (!proxy && policy.transport !== "structured") {
    return false;
  }
  if (
    policy.scheme !== "https" ||
    policy.port !== 443 ||
    policy.allowPrivateNetwork !== false ||
    policy.allowSameOriginRedirects !== false
  ) {
    return false;
  }
  if (policy.host.toLowerCase() !== bundle.apiHost.toLowerCase()) {
    return false;
  }
  if (
    policy.injection.type !== "bearer" ||
    (policy.injection.header !== undefined && policy.injection.header.toLowerCase() !== "authorization")
  ) {
    return false;
  }
  if (proxy ? !policy.envAliases.includes(CUSTOM_OAUTH_TOKEN_ENV_ALIAS) : policy.envAliases.length > 0) {
    return false;
  }
  if (policy.pathPrefixes.length === 0) {
    return false;
  }
  for (const prefix of policy.pathPrefixes) {
    // Every binding prefix must be normalized, end with '/', and stay under a pinned bundle prefix.
    let normalized: string;
    try {
      normalized = normalizeApiPathPrefix(prefix);
    } catch {
      return false;
    }
    if (normalized !== prefix) {
      return false;
    }
    if (!bundle.apiPathPrefixes.some((allowed) => prefix.startsWith(allowed))) {
      return false;
    }
  }
  const allowedMethods = new Set(allowedMethodsForAccess(bundle.access));
  if (
    !Array.isArray(policy.methods) ||
    policy.methods.length === 0 ||
    !policy.methods.every((method) => allowedMethods.has(method.toUpperCase()))
  ) {
    return false;
  }
  return true;
}
