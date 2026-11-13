import type { VaultStoredItem } from "./types.js";

/**
 * Where a provider connection will send a Vault item's key, as the gateway
 * knows it before linking: the endpoint the connection calls, the endpoints
 * the provider's own known entry offers, and the endpoint its stored
 * connection already has.
 */
export type ProviderCredentialDestination = {
  /** The endpoint the caller named; undefined when it named none (the provider's own then serves). */
  baseUrl?: string;
  /** The endpoints the provider's known entry offers: its default, its per-API bases and its card regions. */
  official: readonly string[];
  /** True when the provider id is a known provider's (its own endpoints are `official`). */
  knownProvider: boolean;
  /** The endpoint the provider's stored connection already has, when there is one. */
  storedBaseUrl?: string;
};

/** How long after capture an item counts as typed for the connection being made now. */
export const FRESH_CAPTURE_WINDOW_MS = 30 * 60_000;

/** The capture routes where the operator typed the value: the Providers page and a form card's secret field. */
const OPERATOR_CAPTURE_SOURCES: ReadonlySet<string> = new Set(["provider-ui-capture", "user-prompt"]);

/** One spelling of an endpoint for comparison, as the gateway's discovery check compares them. */
function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/**
 * Why an existing Vault item may not be sent to this destination, or
 * undefined when it may.
 *
 * Linking reads no value, but the connection then sends the key to its
 * endpoint, so the endpoint decides what a link can leak. An item goes to the
 * endpoints the provider's own known entry offers whatever its access mode,
 * since that is the one host its provider's key is for (the provenance check
 * before this one refuses an item that names another provider). An endpoint
 * the caller chose (a custom connection, or a known provider pointed
 * elsewhere) takes only a key the operator typed for this connection:
 *
 * - never a known provider's: its keys go to its own endpoints only, and a
 *   custom endpoint connects under a name of its own;
 * - a fresh capture (Providers page or a form card's secret field, made in
 *   the last half hour, never an import) that names this provider or none;
 * - otherwise only a key whose provenance names this connection, at the
 *   endpoint its stored connection already has.
 *
 * So an agent cannot point an old key (an environment import, another
 * service's token, a key typed for another provider) at a host of its choosing,
 * the rule `storedKeyMayGoTo` already applies to a stored key in discovery.
 */
export function providerCredentialDestinationProblem(params: {
  provider: string;
  item: VaultStoredItem;
  destination: ProviderCredentialDestination;
  now: number;
}): string | undefined {
  const { provider, item, destination } = params;
  const target = destination.baseUrl?.trim() ? trimSlash(destination.baseUrl) : undefined;
  if (!target || destination.official.map(trimSlash).includes(target)) {
    return undefined;
  }
  if (destination.knownProvider) {
    return `an existing Vault key for ${provider} goes only to ${provider}'s own endpoints; connect a custom endpoint under a name of its own`;
  }
  const provenance = item.metadata.provenance;
  const namedProvider = provenance?.provider?.trim().toLowerCase();
  const fresh =
    OPERATOR_CAPTURE_SOURCES.has(provenance?.sourceType ?? "") &&
    item.metadata.exposure !== "legacy-exposed" &&
    params.now - item.createdAt <= FRESH_CAPTURE_WINDOW_MS &&
    (!namedProvider || namedProvider === provider);
  if (fresh) {
    return undefined;
  }
  if (namedProvider === provider && destination.storedBaseUrl && trimSlash(destination.storedBaseUrl) === target) {
    return undefined;
  }
  return "credentialRef is an existing Vault key, and a custom endpoint takes only a key captured for it: ask the operator to enter the key for this endpoint (a secret field, or the Providers page)";
}
