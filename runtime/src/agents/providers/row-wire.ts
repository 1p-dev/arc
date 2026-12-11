import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelApi } from "../../config/types.models.js";
import { resolveProviderWireBaseUrls } from "../../plugins/provider-runtime.js";
import { findNormalizedProviderValue } from "../provider-id.js";
import { getKnownProvider } from "./known-providers.js";
import { filterSameOriginWireBaseUrls, getOwnWireBaseUrl, resolveSameOriginUrl } from "./router-origin-guard.js";
import { fixedOriginUrlKey } from "./sign-in-destination.js";

/** The API and base URL a model is sent on, or a connection names (`models.providers.<id>`). */
export interface Wire {
  api?: string;
  baseUrl?: string;
}

type ProviderConnections = NonNullable<NonNullable<PlayerOneConfig["models"]>["providers"]>;

/** A provider's connection as the config holds it, the providers store's included (the overlay): its id as given, else its normalised spelling. */
export function providerConnection(
  cfg: PlayerOneConfig | undefined,
  provider: string,
): ProviderConnections[string] | undefined {
  const connections = cfg?.models?.providers;
  const direct = connections && Object.hasOwn(connections, provider) ? connections[provider] : undefined;
  return direct ?? findNormalizedProviderValue(connections, provider);
}

/** A URL's scheme and host (which compare without case) and its path, without a trailing slash. */
function urlParts(url: string): { origin: string; path: string } | undefined {
  try {
    const parsed = new URL(url.trim());
    return { origin: parsed.origin, path: parsed.pathname.replace(/\/+$/, "") };
  } catch {
    return undefined;
  }
}

function sameUrl(a: string, b: string): boolean {
  const left = urlParts(a);
  const right = urlParts(b);
  return left && right ? left.origin === right.origin && left.path === right.path : a.trim() === b.trim();
}

/**
 * Where a wire's own path sits once the connection names another base URL than the entry's: the same change of path
 * that takes the entry's base to the wire's (OpenCode: `/zen/v1` to `/zen`; Vercel AI Gateway: the root to `/v1`),
 * made to the connection's. A base that does not end the way the entry's does is used as given.
 */
function movedWirePath(entryBase: string, wirePath: string, chosenBase: string): string {
  const entry = urlParts(entryBase);
  const wire = urlParts(wirePath);
  const chosen = urlParts(chosenBase);
  if (!entry || !wire || !chosen || entry.origin !== wire.origin) {
    return chosenBase;
  }
  const entrySegments = entry.path.split("/").filter(Boolean);
  const wireSegments = wire.path.split("/").filter(Boolean);
  let shared = 0;
  while (
    shared < entrySegments.length &&
    shared < wireSegments.length &&
    entrySegments[shared] === wireSegments[shared]
  ) {
    shared += 1;
  }
  const dropped = entrySegments.slice(shared);
  const added = wireSegments.slice(shared);
  const chosenSegments = chosen.path.split("/").filter(Boolean);
  const tail = chosenSegments.slice(chosenSegments.length - dropped.length);
  if (dropped.length > chosenSegments.length || tail.join("/") !== dropped.join("/")) {
    return chosenBase;
  }
  const kept = chosenSegments.slice(0, chosenSegments.length - dropped.length);
  return `${chosen.origin}/${[...kept, ...added].join("/")}`.replace(/\/+$/, "");
}

/**
 * The API and base URL one of a provider's models is sent on, from the model's own (a catalogue row, as the registry
 * holds it, or a plugin's model) and the provider's connection. The one rule for it, on every path that sends a model
 * (an agent's turn, Arc's endpoint): #164, #165.
 *
 * The curated row owns its wire (operator ruling, 22 Nov 2026). Connecting a built-in provider on Accounts stores the
 * API and base URL of its KNOWN_PROVIDERS entry, and those once replaced every row's at dispatch, so a provider whose
 * rows use several wires sent some on the wrong one: OpenCode Zen's Claude rows on Chat Completions, Vercel AI
 * Gateway's GPT rows on Anthropic Messages, GitHub Copilot's GPT-4.1 on Responses, which Copilot refuses. So, for a
 * curated built-in provider:
 *
 * - an API a config row for this very model names (`modelApi`) is the operator's, and wins;
 * - else the connection's API replaces the row's only when it differs from the entry's. Equal to it, it is the default
 *   that connecting filled in, now or in an older build, and not a choice; an operator who typed the same value chose
 *   nothing a row would notice;
 * - the base URL the connection names is where the row goes: a region or a proxy the operator chose, or the entry's
 *   default (compared with the host's case and a trailing slash ignored). A wire the entry serves at a path of its own
 *   (`baseUrlByApi`) keeps that path: as it is on the entry's default, moved with the base on any other.
 *
 * Any other provider (a custom endpoint, or a built-in whose models are discovered live) is the operator's own: its
 * connection's API and base URL are the wire of every model it serves.
 */
export function rowWire(params: {
  provider: string;
  row: Wire;
  connection: Wire;
  modelApi?: string;
  wireBaseUrls?: Partial<Record<ModelApi, string>>;
}): Wire {
  const { row, connection, modelApi } = params;
  const known = getKnownProvider(params.provider);
  if (!known?.curated) {
    const rawWireBaseUrls =
      params.wireBaseUrls ??
      (connection.baseUrl
        ? resolveProviderWireBaseUrls({ provider: params.provider, baseUrl: connection.baseUrl })
        : undefined);
    const wireBaseUrls = connection.baseUrl
      ? filterSameOriginWireBaseUrls(connection.baseUrl, rawWireBaseUrls)
      : rawWireBaseUrls;
    const safeRowBaseUrl = connection.baseUrl ? resolveSameOriginUrl(connection.baseUrl, row.baseUrl) : row.baseUrl;
    if (wireBaseUrls && Object.keys(wireBaseUrls).length > 0) {
      const api = modelApi ?? row.api ?? connection.api;
      const wireBase = getOwnWireBaseUrl(wireBaseUrls, api);
      return { api, baseUrl: wireBase ?? safeRowBaseUrl ?? connection.baseUrl };
    }
    return { api: modelApi ?? connection.api ?? row.api, baseUrl: connection.baseUrl ?? safeRowBaseUrl };
  }
  const api = modelApi ?? (connection.api && connection.api !== known.api ? connection.api : row.api);
  const wirePath =
    api && known.baseUrlByApi && Object.hasOwn(known.baseUrlByApi, api) ? known.baseUrlByApi[api] : undefined;
  if (!connection.baseUrl) {
    return { api, baseUrl: wirePath ?? row.baseUrl };
  }
  if (known.fixedOrigin) {
    // Fixed-origin hosted providers (such as player-one-provider / player-one-trial) normalize
    // valid root and /v1 base forms via their wireBaseUrls hook anchored strictly to the matched
    // approved HTTPS origin. Unapproved, plaintext http:, userinfo, or malformed bases are never
    // rewritten or double-prefixed so credential and stream guards fail closed.
    const trimmedBaseUrl = connection.baseUrl.trim();
    const candidateKey = fixedOriginUrlKey(trimmedBaseUrl);
    const approvedRootKeys = (
      known.approvedOrigins && known.approvedOrigins.length > 0 ? known.approvedOrigins : [known.baseUrl]
    )
      .map((url) => fixedOriginUrlKey(url))
      .filter((entry): entry is string => entry !== undefined);
    const matchedRoot = candidateKey
      ? approvedRootKeys.find((rootKey) => candidateKey === rootKey || candidateKey.toLowerCase() === `${rootKey}/v1`)
      : undefined;
    if (!matchedRoot) {
      return { api, baseUrl: trimmedBaseUrl };
    }
    const rawWireBaseUrls =
      params.wireBaseUrls ?? resolveProviderWireBaseUrls({ provider: params.provider, baseUrl: trimmedBaseUrl });
    const approvedWireBaseUrls = filterSameOriginWireBaseUrls(matchedRoot, rawWireBaseUrls);
    const wireBase = getOwnWireBaseUrl(approvedWireBaseUrls, api);
    if (wireBase && wireBase.startsWith("https://")) {
      return { api, baseUrl: wireBase };
    }
    const fallbackBaseUrl = wirePath
      ? sameUrl(matchedRoot, known.baseUrl)
        ? wirePath
        : movedWirePath(known.baseUrl, wirePath, matchedRoot)
      : matchedRoot;
    return { api, baseUrl: fallbackBaseUrl };
  }
  if (!wirePath) {
    return { api, baseUrl: connection.baseUrl };
  }
  const baseUrl = sameUrl(connection.baseUrl, known.baseUrl)
    ? wirePath
    : movedWirePath(known.baseUrl, wirePath, connection.baseUrl);
  return { api, baseUrl };
}

/**
 * A model as its provider's connection in `cfg` sends it, by `rowWire`: the path for one that holds a registry row
 * and applies no other config (Arc's endpoint, #165). With no connection it is the row as registered.
 */
export function onConnectionWire<M extends { provider: string; api: string; baseUrl: string }>(
  model: M,
  cfg: PlayerOneConfig | undefined,
): M {
  const connection = providerConnection(cfg, model.provider);
  if (!connection) {
    return model;
  }
  const wire = rowWire({ provider: model.provider, row: model, connection });
  return { ...model, api: wire.api ?? model.api, baseUrl: wire.baseUrl ?? model.baseUrl };
}
