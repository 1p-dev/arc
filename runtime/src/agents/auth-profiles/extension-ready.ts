import {
  isProviderExtensionInstalled,
  type ProviderExtensionInstalledResolver,
} from "../../canon/provider-extension-installed.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import type { AuthProfileCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * True when the runtime extension, connection-mode attachment, or
 * `VirtualAccountAdapter` required to execute `cred` is currently installed.
 *
 * - Virtual accounts (`cred.via`) depend strictly on their registered
 *   `VirtualAccountAdapter` (`getVirtualAccountAdapter(cred.via.adapter)`),
 *   independent of whether a direct provider extension for `cred.provider` is
 *   mounted.
 * - Direct accounts depend on `isProviderExtensionInstalled(cred.provider, cred.type)`.
 */
export function isCredentialExtensionInstalled(
  cred: AuthProfileCredential | undefined,
  deps?: {
    getAdapter?: typeof getVirtualAccountAdapter;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
  },
): boolean {
  if (!cred) {
    return false;
  }
  if (isVirtualAccountCredential(cred)) {
    const getAdapter = deps?.getAdapter ?? getVirtualAccountAdapter;
    return Boolean(getAdapter(cred.via.adapter));
  }
  const checkInstalled = deps?.isExtensionInstalled ?? isProviderExtensionInstalled;
  return checkInstalled(cred.provider, cred.type);
}

/**
 * True when `cred` is a direct subscription credential (`oauth` or `token`)
 * whose required subscription extension/attachment is currently unmounted.
 *
 * Used by spillover guards (`order.ts`, `model-auth.ts`) to ensure a pinned
 * subscription profile never silently spills onto a paid `api_key` profile on
 * the same shared provider ID (D-1205 Choice #3).
 */
export function isAbsentDirectSubscriptionProfile(
  cred: AuthProfileCredential | undefined,
  normalizedProvider?: string,
  deps?: {
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
  },
): boolean {
  if (!cred || isVirtualAccountCredential(cred)) {
    return false;
  }
  if (cred.type !== "oauth" && cred.type !== "token") {
    return false;
  }
  if (normalizedProvider && normalizeProviderIdForAuth(cred.provider) !== normalizedProvider) {
    return false;
  }
  const checkInstalled = deps?.isExtensionInstalled ?? isProviderExtensionInstalled;
  return !checkInstalled(cred.provider, cred.type);
}

/** Plain-word hint naming the missing extension or adapter layer for an absent credential. */
export function missingExtensionHintForCredential(cred: AuthProfileCredential): string {
  if (isVirtualAccountCredential(cred)) {
    return `the "${cred.via.adapter}" router adapter extension is not installed`;
  }
  if (cred.type === "oauth" || cred.type === "token") {
    return `the "${cred.provider}" sign-in extension is not installed`;
  }
  if (cred.type === "machine") {
    return `the "${cred.provider}" machine sign-in extension is not installed`;
  }
  return `the "${cred.provider}" provider extension is not installed`;
}

/** Human-readable fail-closed error message when an explicit profile's extension is absent. */
export function formatMissingExtensionError(cred: AuthProfileCredential, profileId?: string): string {
  const hint = missingExtensionHintForCredential(cred);
  return profileId
    ? `Profile "${profileId}" is unavailable because ${hint}.`
    : `Provider "${cred.provider}" is unavailable because ${hint}.`;
}
