import type { VaultStoredItem } from "./types.js";

/**
 * Where a provider connection will send a Vault item's key, as the gateway
 * knows it before linking: the endpoint the connection calls, the endpoints
 * the provider's own known entry offers, and the endpoint its stored
 * connection already has.
 */
export type ProviderCredentialDestination = {
  /** The endpoint the caller named, when it named one. */
  baseUrl?: string;
  /** True when the caller named none and the connection calls the known provider's own default endpoint. */
  ownEndpoint: boolean;
  /** The endpoints the provider's known entry offers: its default, its per-API bases and its card regions. */
  official: readonly string[];
  /** True when the provider id is a known provider's (its own endpoints are `official`). */
  knownProvider: boolean;
  /** The endpoint the provider's stored connection already has, when there is one. */
  storedBaseUrl?: string;
  /** The agent whose `providers` tool asked, when an agent did. */
  requestedBy?: string;
  /**
   * The provider's keys are another service's general credential (a GitHub token is GitHub Copilot's key), so an item
   * links to it only when it names this provider or was typed for this connection, never an unattributed token stored
   * for something else (git, the GitHub CLI, an MCP server). Its known entry says so (`attributedKeysOnly`).
   */
  attributedOnly?: boolean;
};

/** How long after capture an item counts as typed for the connection being made now. */
export const FRESH_CAPTURE_WINDOW_MS = 30 * 60_000;

/** One spelling of an endpoint for comparison, as the gateway's discovery check compares them. */
function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

/** Typed by the operator for this connection in the last half hour, and never an import. */
function isFreshCaptureFor(params: {
  provider: string;
  item: VaultStoredItem;
  requestedBy?: string;
  now: number;
}): boolean {
  const { item } = params;
  const provenance = item.metadata.provenance;
  if (item.metadata.exposure === "legacy-exposed" || params.now - item.createdAt > FRESH_CAPTURE_WINDOW_MS) {
    return false;
  }
  const namedProvider = provenance?.provider?.trim().toLowerCase();
  // The Accounts page's capture names the provider it was typed for.
  if (provenance?.sourceType === "provider-ui-capture") {
    return namedProvider === params.provider;
  }
  // A form card's secret field names none; it stays bound to the agent that
  // asked for it (its consumer), which already holds use of it.
  return (
    provenance?.sourceType === "user-prompt" &&
    (!namedProvider || namedProvider === params.provider) &&
    Boolean(params.requestedBy) &&
    (provenance.consumers ?? []).includes(params.requestedBy ?? "")
  );
}

/**
 * Where an item that names a provider came from when that names it as the provider's own: typed on the provider's
 * card on Accounts, or linked to the provider there (`provider-credentials.ts`). An environment or config import names
 * a provider by a variable's name alone (`GH_TOKEN` is a git token), so it never does.
 */
const ATTRIBUTING_SOURCE_TYPES: ReadonlySet<string> = new Set(["provider-ui-capture", "provider-connect"]);

/**
 * The item is this provider's own: typed for it on Accounts or linked to it there, and never exposed to a model, or
 * was typed for this connection just now (re-review of lane O, B: an imported `GH_TOKEN` labelled for GitHub Copilot
 * never becomes a Copilot account, whatever an earlier import wrote).
 */
function attributedTo(provider: string, item: VaultStoredItem, requestedBy: string | undefined, now: number): boolean {
  const provenance = item.metadata.provenance;
  const namedProvider = provenance?.provider?.trim().toLowerCase();
  const ownSource =
    namedProvider === provider &&
    item.metadata.exposure !== "legacy-exposed" &&
    ATTRIBUTING_SOURCE_TYPES.has(provenance?.sourceType ?? "");
  return ownSource || isFreshCaptureFor({ provider, item, requestedBy, now });
}

/**
 * Why an existing Vault item may not be sent to this destination, or
 * undefined when it may.
 *
 * Linking reads no value, but the connection then sends the key to its
 * endpoint, so the endpoint decides what a link can leak. An item goes to the
 * endpoints the provider's own known entry offers whatever its access mode,
 * since that is the one host its provider's key is for (the provenance check
 * before this one refuses an item that names another provider). Any other
 * endpoint (a custom connection, a known provider pointed elsewhere, or a
 * provider with no known entry, whose endpoint comes from the config) takes
 * only a key the operator typed for this connection:
 *
 * - never a known provider's: its keys go to its own endpoints only, and a
 *   custom endpoint connects under a name of its own;
 * - a fresh capture: the Accounts page's for this provider, or a form card's
 *   secret field the asking agent requested, made in the last half hour;
 * - otherwise only a key whose provenance names this connection, at the
 *   endpoint its stored connection already has.
 *
 * So an agent cannot point an old key (an environment import, another
 * service's token, a key typed for another provider or another agent) at a
 * host of its choosing, the rule `storedKeyMayGoTo` already applies to a
 * stored key in discovery.
 */
export function providerCredentialDestinationProblem(params: {
  provider: string;
  item: VaultStoredItem;
  destination: ProviderCredentialDestination;
  now: number;
}): string | undefined {
  const { provider, item, destination } = params;
  if (destination.attributedOnly && !attributedTo(provider, item, destination.requestedBy, params.now)) {
    return `credentialRef was not entered for ${provider}: a token stored for something else does not become a ${provider} account. Enter it for ${provider} (its card on Accounts, or a secret field asked for it)`;
  }
  const target = destination.baseUrl?.trim() ? trimSlash(destination.baseUrl) : undefined;
  if (destination.ownEndpoint || (target && destination.official.map(trimSlash).includes(target))) {
    return undefined;
  }
  if (destination.knownProvider) {
    return `${provider} is a known provider, and a stored key for it is sent only to ${provider}'s own endpoints; connect a custom endpoint under a name of its own`;
  }
  if (isFreshCaptureFor({ provider, item, requestedBy: destination.requestedBy, now: params.now })) {
    return undefined;
  }
  const namedProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
  if (
    namedProvider === provider &&
    target &&
    destination.storedBaseUrl &&
    trimSlash(destination.storedBaseUrl) === target
  ) {
    return undefined;
  }
  return "credentialRef is a key already in the Vault, and a custom endpoint takes only a key entered for it: enter the key for this endpoint (the Accounts page, or a secret field)";
}
