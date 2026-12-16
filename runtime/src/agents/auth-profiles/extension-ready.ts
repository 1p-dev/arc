import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID } from "../../canon/player-one-voice.js";
import {
  isProviderExtensionInstalled,
  type ProviderExtensionInstalledResolver,
} from "../../canon/provider-extension-installed.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { getKnownProvider } from "../providers/known-providers.js";
import { getVirtualAccountAdapter, type VirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import type { AuthProfileCredential } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/**
 * Known providers that have a first-class or detachable OAuth, device-code, or
 * sign-in token subscription mode (including shared-ID providers `anthropic`
 * and `xai`, whose subscription extension/attachment can be unmounted while
 * their `api_key` mode stays installed — D-1205).
 */
const SUBSCRIPTION_CAPABLE_PROVIDERS: ReadonlySet<string> = new Set([
  "anthropic",
  "xai",
  "openai-codex",
  "google-gemini-cli",
  "github-copilot",
  "minimax-portal",
  "chutes",
  "openrouter",
  "kimi",
]);

function isFixtureOrTestCatalogueProvider(normalizedProvider: string): boolean {
  return isFixtureProvider(normalizedProvider) || normalizedProvider.startsWith("player-one-fixture-");
}

function isKnownExtensionBackedProvider(normalizedProvider: string): boolean {
  return (
    SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalizedProvider) ||
    curatedProviderBillingFacts(normalizedProvider) !== undefined ||
    getKnownProvider(normalizedProvider) !== undefined
  );
}

/**
 * True when an active extension supplies OAuth or device-code sign-in for
 * `provider` (device-code logins such as `minimax-portal` persist as `type: "oauth"`).
 */
export function isOAuthExtensionInstalled(
  provider: string,
  checkInstalled: ProviderExtensionInstalledResolver = isProviderExtensionInstalled,
): boolean {
  const normalized = normalizeProviderIdForAuth(provider);
  if (!normalized) {
    return false;
  }
  if (isFixtureOrTestCatalogueProvider(normalized)) {
    return true;
  }
  if (checkInstalled(provider, "oauth") || checkInstalled(provider, "device_code")) {
    return true;
  }
  if (!isKnownExtensionBackedProvider(normalized)) {
    return true;
  }
  return !SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalized) && checkInstalled(provider, "api_key");
}

/**
 * True when `providerId` without stored profiles (keyless, fixture, or custom
 * operator-defined endpoint) is available for routing.
 */
export function isProviderExtensionAvailableForRouter(
  providerId: string,
  checkInstalled: ProviderExtensionInstalledResolver = isProviderExtensionInstalled,
): boolean {
  const normalized = normalizeProviderIdForAuth(providerId);
  if (!normalized) {
    return false;
  }
  if (isFixtureOrTestCatalogueProvider(normalized)) {
    return true;
  }
  if (checkInstalled(providerId)) {
    return true;
  }
  if (normalized === "cloud-ollama" && checkInstalled("ollama")) {
    return true;
  }
  // Custom operator-defined OpenAI/Anthropic-compatible endpoints have no bundled extension.
  return !isKnownExtensionBackedProvider(normalized);
}

/**
 * True when the runtime extension, connection-mode attachment, or
 * `VirtualAccountAdapter` required to execute `cred` is currently installed.
 *
 * - Virtual accounts (`cred.via`) depend strictly on their registered
 *   `VirtualAccountAdapter` (`getVirtualAccountAdapter(cred.via.adapter)`),
 *   independent of whether a direct provider extension for `cred.provider` is
 *   mounted.
 * - Direct OAuth/token/machine credentials require an installed extension or
 *   attachment supporting that sign-in mode.
 * - Direct API-key credentials require an installed extension for known/curated
 *   providers (and `ollama` for `cloud-ollama`), while allowing custom
 *   operator-defined endpoints that have no bundled extension.
 */
export function isCredentialExtensionInstalled(
  cred: AuthProfileCredential | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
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
  const normalized = normalizeProviderIdForAuth(cred.provider);
  if (!normalized) {
    return false;
  }
  if (isFixtureOrTestCatalogueProvider(normalized)) {
    return true;
  }
  // Player One Voice is the runtime's own transcriber (media-understanding/player-one-voice-provider.ts), not an
  // extension's: no extension ever provides it, so none can be missing. Its catalogue file made it read as
  // extension-backed, which dropped the platform's key from every order and refused every hosted transcription as
  // "no account that can serve" (T-1207, broken since v4.0.52).
  if (normalized === PLAYER_ONE_VOICE_PROVIDER_ID && cred.type === "api_key") {
    return true;
  }
  const checkInstalled = deps?.isExtensionInstalled ?? isProviderExtensionInstalled;
  if (cred.type === "machine") {
    return checkInstalled(cred.provider, "machine");
  }
  if (!isKnownExtensionBackedProvider(normalized)) {
    return true;
  }
  if (cred.type === "oauth") {
    return (
      checkInstalled(cred.provider, "oauth") ||
      checkInstalled(cred.provider, "device_code") ||
      (!SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalized) && checkInstalled(cred.provider, "api_key"))
    );
  }
  if (cred.type === "token") {
    return (
      checkInstalled(cred.provider, "token") ||
      checkInstalled(cred.provider, "oauth") ||
      checkInstalled(cred.provider, "device_code") ||
      (!SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalized) && checkInstalled(cred.provider, "api_key"))
    );
  }
  if (checkInstalled(cred.provider, "api_key")) {
    return true;
  }
  return normalized === "cloud-ollama" && checkInstalled("ollama", "api_key");
}

/** Sign-in auth mode (`"oauth"` or `"token"`) of a stored credential, or `undefined` otherwise. */
export function signInModeOfCredential(cred: AuthProfileCredential | undefined): "oauth" | "token" | undefined {
  if (!cred) {
    return undefined;
  }
  if (cred.type === "oauth") {
    return "oauth";
  }
  if (cred.type === "token") {
    return "token";
  }
  return undefined;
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
  return !isCredentialExtensionInstalled(cred, deps);
}

/** Plain notice for a sign-in provider Arc no longer supports (D-1215: Gemini CLI OAuth removed). */
const RETIRED_PROVIDER_NOTICES: Readonly<Record<string, string>> = {
  "google-gemini-cli": "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.",
};

/** Plain operator notice when `providerId` is a retired provider, or undefined. */
export function retiredProviderNotice(providerId: string): string | undefined {
  const normalized = normalizeProviderIdForAuth(providerId);
  return normalized ? RETIRED_PROVIDER_NOTICES[normalized] : undefined;
}

/** Plain-word hint naming the missing extension or adapter layer for an absent credential. */
export function missingExtensionHintForCredential(cred: AuthProfileCredential): string {
  if (isVirtualAccountCredential(cred)) {
    return `the "${cred.via.adapter}" router adapter extension is not installed`;
  }
  const retired = retiredProviderNotice(cred.provider);
  if (retired) {
    return retired;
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
  if (!isVirtualAccountCredential(cred)) {
    const retired = retiredProviderNotice(cred.provider);
    if (retired) {
      return retired;
    }
  }
  const hint = missingExtensionHintForCredential(cred);
  return profileId
    ? `Profile "${profileId}" is unavailable because ${hint}.`
    : `Provider "${cred.provider}" is unavailable because ${hint}.`;
}
