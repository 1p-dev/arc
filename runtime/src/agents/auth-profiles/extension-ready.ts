import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID } from "../../canon/player-one-voice.js";
import {
  isProviderExtensionInstalled,
  providerExtensionInstalledState,
  type ProviderExtensionInstalledCredType,
  type ProviderExtensionInstalledResolver,
  type ProviderExtensionInstalledState,
  type ProviderExtensionInstalledStateResolver,
} from "../../canon/provider-extension-installed.js";
import { curatedProviderBillingFacts } from "../../catalog/curated-models.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { getKnownProvider } from "../providers/known-providers.js";
import { getVirtualAccountAdapter, type VirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import { modelOverrideProfileId } from "../routing/removed-account-refusal.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/** Error code stamped on `FailoverError` when an account's required provider or adapter extension is absent. */
export const EXTENSION_NOT_INSTALLED_ERROR_CODE = "extension_not_installed";

/** Error code when the extension list can't be read, so whether an account's extension is installed isn't known. */
export const EXTENSION_STATE_UNREADABLE_ERROR_CODE = "extension_state_unreadable";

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
  return !mayCredentialExtensionServe(cred, deps);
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

/**
 * Providers whose calls never carry a stored key, and why. No extension provides one, so a key saved for it reads as
 * not installed, and installing something would not make it serve: the words say what the provider uses instead.
 */
const KEY_NEVER_USED: Readonly<Record<string, string>> = {
  // `anthropic-vertex-stream.ts` signs every request with Google's own credentials.
  "anthropic-vertex": "Claude on Vertex AI uses this computer's Google Cloud login, not an API key",
};

/** Why an API key saved for `providerId` never serves, as a clause with no full stop; undefined when one can. */
export function keyNeverUsedReason(providerId: string): string | undefined {
  const normalized = normalizeProviderIdForAuth(providerId);
  return normalized ? KEY_NEVER_USED[normalized] : undefined;
}

/** Heading for a refusal on an account whose extension is not installed, or whose key its provider never uses. */
export function missingExtensionTitle(providerId: string): string {
  return keyNeverUsedReason(providerId) ? "This API key can't be used" : "Extension is not installed";
}

/** The extension or adapter layer `cred` needs, in plain words. */
function extensionNameForCredential(cred: AuthProfileCredential): string {
  if (isVirtualAccountCredential(cred)) {
    return `the "${cred.via.adapter}" router adapter extension`;
  }
  if (cred.type === "oauth" || cred.type === "token") {
    return `the "${cred.provider}" sign-in extension`;
  }
  if (cred.type === "machine") {
    return `the "${cred.provider}" machine sign-in extension`;
  }
  return `the "${cred.provider}" provider extension`;
}

/** Plain-word hint naming the missing extension or adapter layer for an absent credential. */
export function missingExtensionHintForCredential(cred: AuthProfileCredential): string {
  const instead = isVirtualAccountCredential(cred)
    ? undefined
    : (retiredProviderNotice(cred.provider) ??
      (cred.type === "api_key" ? keyNeverUsedReason(cred.provider) : undefined));
  return instead ?? `${extensionNameForCredential(cred)} is not installed`;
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

/** Heading for `formatPinnedMissingExtensionRefusal`. */
export function pinnedMissingExtensionTitle(cred: AuthProfileCredential): string {
  return credentialExtensionState(cred) === "unknown"
    ? "Extensions can't be read"
    : missingExtensionTitle(cred.provider);
}

/**
 * Chat-facing refusal when an operator-picked account's extension or adapter is not installed, or can't be checked.
 * Never includes an email address or raw account profile id.
 */
export function formatPinnedMissingExtensionRefusal(cred: AuthProfileCredential): string {
  if (!isVirtualAccountCredential(cred)) {
    const retired = retiredProviderNotice(cred.provider);
    if (retired) {
      return retired;
    }
  }
  if (credentialExtensionState(cred) === "unknown") {
    return `This chat's picked account cannot run because Arc can't read whether ${extensionNameForCredential(cred)} is installed. Nothing else was tried. Try again in a moment, or pick another model or account.`;
  }
  const hint = missingExtensionHintForCredential(cred);
  const install = hint === keyNeverUsedReason(cred.provider) ? "" : ", or install the extension";
  return `This chat's picked account cannot run because ${hint}. Nothing else was tried. Pick another model or account${install}.`;
}

/**
 * Fallback chat-facing refusal when a missing-extension error is caught without the stored credential in hand.
 * Never includes an email address or raw account profile id.
 */
export function formatMissingExtensionFallbackRefusal(provider: string): string {
  const retired = retiredProviderNotice(provider);
  if (retired) {
    return retired;
  }
  const keyUnused = keyNeverUsedReason(provider);
  if (keyUnused) {
    return `This chat's picked account cannot run because ${keyUnused}. Nothing else was tried. Pick another model or account.`;
  }
  return `This chat's picked account cannot run because the "${provider}" provider extension is not installed. Nothing else was tried. Pick another model or account, or install the extension.`;
}

type SessionPinExtensionCheckEntry = {
  modelOverride?: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  authProfileOverrideCompactionCount?: number;
};

export type CredentialExtensionState = ProviderExtensionInstalledState;

function combineExtensionStates(states: readonly CredentialExtensionState[]): CredentialExtensionState {
  if (states.includes("installed")) {
    return "installed";
  }
  if (states.includes("unknown")) {
    return "unknown";
  }
  return "not_installed";
}

/**
 * 3-state extension readiness check for `cred`:
 * - `"installed"`: required provider extension or in-memory router adapter is present.
 * - `"not_installed"`: confirmed absent (for `:via:` router accounts, both no registered adapter
 *   in memory AND the manifest check returning `"not_installed"`).
 * - `"unknown"`: not known yet (failed extension-list read, or a router adapter whose manifest
 *   is present/unknown while the adapter has not been registered in memory yet).
 */
export function credentialExtensionState(
  cred: AuthProfileCredential | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
    extensionInstalledState?: ProviderExtensionInstalledStateResolver;
  },
): CredentialExtensionState {
  if (!cred) {
    return "not_installed";
  }
  const checkState: ProviderExtensionInstalledStateResolver =
    deps?.extensionInstalledState ??
    (deps?.isExtensionInstalled
      ? (id, credType) => (deps.isExtensionInstalled!(id, credType) ? "installed" : "not_installed")
      : providerExtensionInstalledState);
  if (isVirtualAccountCredential(cred)) {
    const getAdapter = deps?.getAdapter ?? getVirtualAccountAdapter;
    if (getAdapter(cred.via.adapter)) {
      return "installed";
    }
    return checkState(cred.via.adapter) === "not_installed" ? "not_installed" : "unknown";
  }
  const normalized = normalizeProviderIdForAuth(cred.provider);
  if (!normalized) {
    return "not_installed";
  }
  if (isFixtureOrTestCatalogueProvider(normalized)) {
    return "installed";
  }
  if (normalized === PLAYER_ONE_VOICE_PROVIDER_ID && cred.type === "api_key") {
    return "installed";
  }
  if (cred.type === "machine") {
    return checkState(cred.provider, "machine");
  }
  if (!isKnownExtensionBackedProvider(normalized)) {
    return "installed";
  }
  const checkModes = (modes: readonly ProviderExtensionInstalledCredType[]) =>
    combineExtensionStates(modes.map((mode) => checkState(cred.provider, mode)));
  if (cred.type === "oauth") {
    const modes: ProviderExtensionInstalledCredType[] = SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalized)
      ? ["oauth", "device_code"]
      : ["oauth", "device_code", "api_key"];
    return checkModes(modes);
  }
  if (cred.type === "token") {
    const modes: ProviderExtensionInstalledCredType[] = SUBSCRIPTION_CAPABLE_PROVIDERS.has(normalized)
      ? ["token", "oauth", "device_code"]
      : ["token", "oauth", "device_code", "api_key"];
    return checkModes(modes);
  }
  const apiKeyState = checkState(cred.provider, "api_key");
  if (apiKeyState === "installed") {
    return "installed";
  }
  if (normalized === "cloud-ollama") {
    return combineExtensionStates([apiKeyState, checkState("ollama", "api_key")]);
  }
  return apiKeyState;
}

/**
 * May `cred` serve, and so pay? Its extension must be known to be installed: while the extension list can't be read, an
 * account whose extension may be removed or switched off pays for nothing. A router account whose extension is there but
 * whose adapter isn't registered yet stays in, since nothing can be sent on it until the adapter loads.
 */
export function mayCredentialExtensionServe(
  cred: AuthProfileCredential | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
  },
): boolean {
  if (credentialExtensionState(cred, deps) === "installed") {
    return true;
  }
  return Boolean(
    cred &&
    isVirtualAccountCredential(cred) &&
    (deps?.isExtensionInstalled ?? isProviderExtensionInstalled)(cred.via.adapter),
  );
}

/**
 * True when `cred`'s extension state is `"not_installed"` or `"unknown"` (not confirmed installed).
 * Used to preserve a person's pinned account while the extension is confirmed missing or not yet known.
 */
export function isCredentialExtensionNotConfirmedInstalled(
  cred: AuthProfileCredential | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
    extensionInstalledState?: ProviderExtensionInstalledStateResolver;
  },
): boolean {
  return credentialExtensionState(cred, deps) !== "installed";
}

function findPinnedAccountMatching(
  entry: SessionPinExtensionCheckEntry | undefined,
  store: AuthProfileStore | undefined,
  predicate: (cred: AuthProfileCredential) => boolean,
): { profileId: string; credential: AuthProfileCredential } | undefined {
  if (!entry || !store?.profiles) {
    return undefined;
  }
  const fromModel = modelOverrideProfileId(entry.modelOverride);
  if (fromModel) {
    const cred = store.profiles[fromModel];
    if (cred && predicate(cred)) {
      return { profileId: fromModel, credential: cred };
    }
  }
  const fromAuth = entry.authProfileOverride?.trim();
  if (fromAuth) {
    const source =
      entry.authProfileOverrideSource ??
      (typeof entry.authProfileOverrideCompactionCount === "number" ? "auto" : "user");
    if (source === "user") {
      const cred = store.profiles[fromAuth];
      if (cred && predicate(cred)) {
        return { profileId: fromAuth, credential: cred };
      }
    }
  }
  return undefined;
}

/**
 * Return the operator-picked account on a session row (`model@<account>` or deliberate `"user"`
 * `authProfileOverride`, never `"auto"`) when that account is stored and can't run for want of its extension or router
 * adapter: it is not installed, or the extension list can't be read (`mayCredentialExtensionServe`). The turn is held
 * to that account and refused, and no other account pays.
 */
export function pinnedAccountMissingExtension(
  entry: SessionPinExtensionCheckEntry | undefined,
  store: AuthProfileStore | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
  },
): { profileId: string; credential: AuthProfileCredential } | undefined {
  return findPinnedAccountMatching(entry, store, (cred) => !mayCredentialExtensionServe(cred, deps));
}

/**
 * Return the operator-picked account on a session row when its extension or router adapter state
 * is `"not_installed"` or `"unknown"` (not confirmed installed), so neither pin cleanup nor a saved fallback erases it.
 */
export function pinnedAccountExtensionNotConfirmedInstalled(
  entry: SessionPinExtensionCheckEntry | undefined,
  store: AuthProfileStore | undefined,
  deps?: {
    getAdapter?: (adapterId: string) => Pick<VirtualAccountAdapter, "connectionHealth"> | undefined;
    isExtensionInstalled?: ProviderExtensionInstalledResolver;
  },
): { profileId: string; credential: AuthProfileCredential } | undefined {
  return findPinnedAccountMatching(entry, store, (cred) => isCredentialExtensionNotConfirmedInstalled(cred, deps));
}
