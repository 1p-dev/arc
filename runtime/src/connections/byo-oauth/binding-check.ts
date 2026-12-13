/**
 * Whether a Vault use binding may carry a connected provider's access token.
 *
 * An agent writes a binding's consumer and its target, so naming the right
 * consumer proves nothing: with only that checked, an agent holding `use` on a
 * Dropbox connection could bind it to a server of its own and be sent the
 * token. The token goes to the provider's own API and nowhere else: over
 * https on 443, as a bearer on Authorization, under the paths the adapter's
 * API targets name, and never to a private address. These are the checks
 * Google Workspace's projector makes on its own bindings.
 */
import type {
  VaultAuthorizationContext,
  VaultHttpTokenFreeLinkRule,
  VaultUseBinding,
  VaultUseSession,
} from "../../vault/types.js";
import type { TokenFreeLinkRule } from "../answer-links.js";
import { byoTokenEnvAlias } from "./broker.js";
import type { ByoApiTarget } from "./types.js";

function coversTokenFreeLinks(
  policyRules: readonly VaultHttpTokenFreeLinkRule[] | undefined,
  requiredRules: readonly TokenFreeLinkRule[] | undefined,
): boolean {
  if (!requiredRules?.length) {
    return true;
  }
  if (!policyRules?.length) {
    return false;
  }
  return requiredRules.every((required) => {
    const requiredPath = required.onPathsWith?.toLowerCase();
    return required.keys.every((key) =>
      policyRules.some((actual) => {
        if (!actual.keys.includes(key)) {
          return false;
        }
        if (!actual.onPathsWith) {
          return true;
        }
        return requiredPath !== undefined && requiredPath.includes(actual.onPathsWith.toLowerCase());
      }),
    );
  });
}

export type ByoBindingCheckInput = {
  binding: VaultUseBinding;
  session: VaultUseSession;
  context: VaultAuthorizationContext;
};

export function byoBindingProblem(
  input: ByoBindingCheckInput,
  consumer: string,
  apiTargets: readonly ByoApiTarget[],
): string | undefined {
  const useHint = apiTargets.length > 0 ? "; obtain this binding with `connections use` instead" : "";
  const invalid = `${consumer} vault binding is invalid${useHint}`;
  const policy = input.binding.policy;
  if (input.session?.consumer !== consumer || input.context?.consumer !== consumer || policy?.protocol !== "http") {
    return invalid;
  }
  const proxy = policy.transport === "proxy";
  if (!proxy && policy.transport !== "structured") {
    return invalid;
  }
  const host = policy.host.toLowerCase();
  const target = apiTargets.find((entry) => entry.host.toLowerCase() === host);
  if (!target || policy.scheme !== "https" || policy.port !== 443 || policy.allowPrivateNetwork) {
    return invalid;
  }
  if (
    policy.injection.type !== "bearer" ||
    (policy.injection.header !== undefined && policy.injection.header.toLowerCase() !== "authorization")
  ) {
    return invalid;
  }
  if (proxy ? !policy.envAliases.includes(byoTokenEnvAlias(consumer)) : policy.envAliases.length > 0) {
    return invalid;
  }
  if (!coversTokenFreeLinks(policy.tokenFreeLinks, target.tokenFreeLinks)) {
    return `${consumer} vault binding is invalid: missing required token-free link rules; obtain this binding with \`connections use\` instead`;
  }
  if (
    policy.pathPrefixes.length === 0 ||
    !policy.pathPrefixes.every((prefix) => target.pathPrefixes.some((allowed) => prefix.startsWith(allowed)))
  ) {
    return invalid;
  }
  return undefined;
}

export function byoBindingAllowed(
  input: ByoBindingCheckInput,
  consumer: string,
  apiTargets: readonly ByoApiTarget[],
): boolean {
  return byoBindingProblem(input, consumer, apiTargets) === undefined;
}
