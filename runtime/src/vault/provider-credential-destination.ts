import { PLATFORM_MANAGED_KEY_LINK_REFUSAL, isPlatformManagedVaultItem } from "./managed-items.js";
import { PROVIDER_OWN_SOURCE_TYPES, ROUTER_MINTED_SOURCE_TYPE } from "./provenance.js";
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
  /** The known provider's own default endpoint, which a connection naming none (`ownEndpoint`) calls. */
  ownBaseUrl?: string;
  /**
   * Where `itemId` goes today as the key of `provider`'s accounts: the endpoints of that provider's stored connection,
   * or of its known entry when the connection stores none. Empty when the item is the key of none of its accounts.
   */
  itemEndpointsVia?: (provider: string, itemId: string) => readonly string[];
  /** The link a confirm step answered for (`KeyLinkConfirmFacts`): it goes ahead only when it names the same item and host. */
  confirmedLink?: ConfirmedKeyLink;
};

/** What a confirmed link names: the Vault item and the host (a URL origin) the connection sends it to. */
export type ConfirmedKeyLink = { itemId: string; host: string };

/**
 * A link that goes ahead only after a confirm (Frank's "don't lock agents down; confirm instead"), and what the confirm
 * names. `other-provider`: a key stored for another provider, to the host that provider already sends it to.
 * `own-import`: a key the asking agent put in the Vault itself, to a custom endpoint.
 */
export type KeyLinkConfirmFacts = {
  reason: "other-provider" | "own-import";
  itemId: string;
  itemTitle: string;
  itemVersion: number;
  /** The provider the item was stored for (`other-provider`). */
  originalProvider?: string;
  /** The agent that put the item in the Vault (`own-import`), and whether it was made by the Vault's generate. */
  createdBy?: string;
  generated?: boolean;
  /** The provider being connected. */
  provider: string;
  /** The URL origin (scheme, host and port) the connection sends the key to. */
  host: string;
  /** That origin with the endpoint's path: where on the host the key goes. */
  endpoint: string;
};

/** The tag a phone line's own secrets carry (`voice/telephony/secrets.ts`). */
const PHONE_LINE_TAG = "phone-line";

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
    // Typed on the provider's card or linked to it on Accounts. An environment or config import names a provider by a
    // variable's name alone (`GH_TOKEN` is a git token), so it never makes the item the provider's own.
    PROVIDER_OWN_SOURCE_TYPES.has(provenance?.sourceType ?? "");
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
  // A key Arc made for one router goes to the endpoint it was made for and nowhere else: no other rule below (a known
  // endpoint, the row's stored address, a fresh capture) may send it on (review-750 P1-1).
  const boundTo = routerMintedEndpoint(item);
  if (boundTo !== undefined || item.metadata.provenance?.sourceType?.trim() === ROUTER_MINTED_SOURCE_TYPE) {
    const namedProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
    if (namedProvider === provider && target !== undefined && boundTo === target) {
      return undefined;
    }
    return `credentialRef is a client key Arc made for ${namedProvider ?? "a router"} at ${item.metadata.provenance?.boundEndpoint ?? "one address"}, and it goes only there. To connect a router at another address, run providers connect_router with that address: it makes a key for it`;
  }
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

/**
 * The endpoint a key the gateway made for a router is bound to (`router-minted`, written by the gateway alone), in
 * the spelling `trimSlash` compares; undefined for any other item.
 */
export function routerMintedEndpoint(item: VaultStoredItem): string | undefined {
  const provenance = item.metadata.provenance;
  if (provenance?.sourceType?.trim() !== ROUTER_MINTED_SOURCE_TYPE || !provenance.boundEndpoint?.trim()) {
    return undefined;
  }
  return trimSlash(provenance.boundEndpoint);
}

/** The URL origin (scheme, host and port) of an http(s) endpoint, or undefined for anything else. */
export function endpointOrigin(url: string | undefined): string | undefined {
  if (!url?.trim()) {
    return undefined;
  }
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return undefined;
    }
    if (parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * An endpoint as the link rule compares it: its origin and its path segments, dot segments resolved by the URL parser
 * and trailing slashes dropped. Undefined for anything `endpointOrigin` refuses, and for an endpoint with a query or a
 * fragment, which no base address carries.
 */
export function endpointScope(
  url: string | undefined,
): { origin: string; segments: string[]; endpoint: string } | undefined {
  const origin = endpointOrigin(url);
  if (!origin || !url) {
    return undefined;
  }
  const parsed = new URL(url.trim());
  if (parsed.search || parsed.hash || url.includes("?") || url.includes("#")) {
    return undefined;
  }
  const path = parsed.pathname.replace(/\/+$/u, "");
  const segments = path ? path.split("/").slice(1) : [];
  // A segment that a server could decode into a separator or a dot segment (`..%2F..%2Facct`, `%5C`) hides a path
  // the prefix rule cannot see.
  if (segments.some(hidesPath)) {
    return undefined;
  }
  return { origin, segments, endpoint: `${origin}${path}` };
}

/** Whether a path segment decodes to a separator or a dot segment, or does not decode at all. */
function hidesPath(segment: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return true;
  }
  return decoded.includes("/") || decoded.includes("\\") || decoded === "." || decoded === "..";
}

/** One path is the other's start, on whole segments: `/` and `/v1` share a service, `/v1/a` and `/v1/b` do not. */
function sameServicePath(a: readonly string[], b: readonly string[]): boolean {
  const shorter = a.length <= b.length ? a : b;
  const longer = shorter === a ? b : a;
  return shorter.every((segment, index) => segment === longer[index]);
}

/** The endpoint the connection will call: the one named, or the known provider's own default. */
function destinationEndpoint(destination: ProviderCredentialDestination): string | undefined {
  if (destination.baseUrl?.trim()) {
    return destination.baseUrl;
  }
  return destination.ownEndpoint ? destination.ownBaseUrl : undefined;
}

/**
 * A key whose provenance names another provider (`originalProvider`), checked before the link. It may go only to an
 * endpoint where it already goes: the destination must be on an origin its original provider sends it to today, as the
 * key of one of that provider's accounts (`itemEndpointsVia`), with one path the other's start on whole segments. So the
 * same service under a new connection (1p-provider's key at `/` to player-one-provider at `/v1`, both on
 * providers.1p.dev) links after a confirm, while another host, or another tenant's path on a host that splits tenants
 * by path (`/v1/<account>/...`), never takes it: an agent still cannot point an existing key at a destination of its
 * choosing. Names alone decide nothing. `facts` is what the confirm names; `problem` is a refusal.
 */
export function otherProviderKeyLink(params: {
  provider: string;
  originalProvider: string;
  item: VaultStoredItem;
  destination: ProviderCredentialDestination;
}): { facts: KeyLinkConfirmFacts } | { problem: string } {
  const { provider, originalProvider, item, destination } = params;
  // A key the platform owns is no one's to move to another provider, so there is nothing to confirm.
  if (isPlatformManagedVaultItem(item.metadata)) {
    return { problem: PLATFORM_MANAGED_KEY_LINK_REFUSAL };
  }
  const refused = `credentialRef provenance belongs to a different provider (${originalProvider})`;
  if (item.metadata.provenance?.sourceType?.trim() === ROUTER_MINTED_SOURCE_TYPE) {
    return {
      problem: `${refused}: Arc made it for that router connection alone, and it goes to no other. Connect ${provider} with a key of its own`,
    };
  }
  if (destination.attributedOnly) {
    return {
      problem: `${refused}, and ${provider} takes only a key entered for it. Enter it for ${provider} (its card on Accounts, or a secret field asked for it)`,
    };
  }
  const endpoint = destinationEndpoint(destination);
  const target = endpointScope(endpoint);
  if (!endpoint || !target) {
    return { problem: `${refused}, and this connection names no endpoint it could be checked against` };
  }
  const host = target.origin;
  if (destination.knownProvider && !destination.official.map(trimSlash).includes(trimSlash(endpoint))) {
    return {
      problem: `${refused}, and ${provider} is a known provider whose connections call only its own endpoints`,
    };
  }
  const usedAt = (destination.itemEndpointsVia?.(originalProvider, item.id) ?? [])
    .map(endpointScope)
    .filter((scope): scope is NonNullable<typeof scope> => scope !== undefined);
  if (!usedAt.some((used) => used.origin === host && sameServicePath(used.segments, target.segments))) {
    const where =
      usedAt.length > 0
        ? `${originalProvider} sends it to ${[...new Set(usedAt.map((used) => used.endpoint))].join(", ")}`
        : `it is the key of no ${originalProvider} account`;
    return {
      problem: `${refused}: it may go only to an endpoint it already goes to, and ${where}, not ${target.endpoint}. A key goes to a new endpoint only when it is entered for it (the Accounts page, or a secret field)`,
    };
  }
  return {
    facts: {
      reason: "other-provider",
      itemId: item.id,
      itemTitle: item.metadata.title,
      itemVersion: item.currentVersion,
      originalProvider,
      provider,
      host,
      endpoint: target.endpoint,
    },
  };
}

/**
 * A key the asking agent put in the Vault itself (its own `agent-import`, which is also how the Vault's generate saves a
 * value), to a custom endpoint, after a confirm; undefined when the item is not one. That agent can already send the
 * value anywhere with `vault:{id}` in a command, so the destination rule protects nothing there. Another agent's
 * import, an environment import and anything the operator typed keep the rule.
 */
export function ownImportKeyLink(params: {
  provider: string;
  item: VaultStoredItem;
  destination: ProviderCredentialDestination;
}): { facts: KeyLinkConfirmFacts } | undefined {
  const { provider, item, destination } = params;
  const provenance = item.metadata.provenance;
  const requestedBy = destination.requestedBy?.trim();
  const target = endpointScope(destination.baseUrl);
  if (
    !requestedBy ||
    !target ||
    destination.knownProvider ||
    destination.attributedOnly ||
    provenance?.sourceType !== "agent-import" ||
    provenance.provider?.trim() ||
    item.creator.principalType !== "agent" ||
    item.creator.principalId !== requestedBy ||
    // A phone line's secret is minted for the line, not a value the agent made to use elsewhere.
    item.metadata.tags.includes(PHONE_LINE_TAG)
  ) {
    return undefined;
  }
  return {
    facts: {
      reason: "own-import",
      itemId: item.id,
      itemTitle: item.metadata.title,
      itemVersion: item.currentVersion,
      createdBy: requestedBy,
      generated: item.metadata.tags.includes("agent-generated"),
      provider,
      host: target.origin,
      endpoint: target.endpoint,
    },
  };
}

/** Whether the confirm the destination carries answers for exactly this link. */
export function linkConfirmed(facts: KeyLinkConfirmFacts, destination: ProviderCredentialDestination): boolean {
  const confirmed = destination.confirmedLink;
  return confirmed !== undefined && confirmed.itemId === facts.itemId && confirmed.host === facts.host;
}
