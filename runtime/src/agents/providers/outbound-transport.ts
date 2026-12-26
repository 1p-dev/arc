import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { RoutableKind } from "../../canon/account-routability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelApi } from "../../config/types.models.js";
import {
  isRouterConnectionAccount,
  routerPoolReachesAccountOffInArc,
  routerPoolReachesAccountOutsideMembers,
} from "../auth-profiles/account-use-refusal.js";
import { ensureAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { customApiWire } from "../custom-api-wire.js";
import { isRoutingStoreAvailable } from "../routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  isHardPoolFenceId,
  readAccountPool,
  type AccountPool,
} from "../routing/pools-store.js";
import { accountRefForReader, refusalMayNameAccounts } from "../turn-use-scope.js";
import { recordVirtualAccountFailureTrace, sanitizeFailureTraceText } from "./outbound-transport-trace.js";
import { bindRouterCredentialOfProfile, resolveConnectionBaseUrl } from "./router-credential-binding.js";
import { resolveRouterKeyState, swapRetiredRouterKey } from "./router-key-rotation.js";
import { readStreamAuthProfileId } from "./served-model-capture.js";
import { getProvider } from "./store.js";
import {
  getVirtualAccountAdapter,
  type AdapterConnectionContext,
  type AdapterConnectionHealth,
  type ClassifiedProviderError,
  type OutboundProviderRequest,
  type PreparedProviderRequest,
  type ProviderWireError,
  type ResponseHeaderInput,
  type ResponseTraceMeta,
  type VirtualAccountAdapter,
  type VirtualAccountFailureTrace,
  type VirtualAccountVia,
  parseVirtualAccountProfileId,
} from "./virtual-account-adapter.js";

export {
  clearVirtualAccountFailureTracesForTests,
  formatVirtualAccountFailureLogLine,
  getLastVirtualAccountFailureTrace,
  listRecentVirtualAccountFailureTraces,
  recordVirtualAccountFailureTrace,
  sanitizeFailureTrace,
  sanitizeFailureTraceText,
} from "./outbound-transport-trace.js";

/** Non-enumerable stream option carrying the call's `RoutableKind` to the transport seam. */
export const ARC_STREAM_ROUTING_KIND = Symbol.for("player-one.streamRoutingKind");
/** Non-enumerable marker preventing double transport rewriting across nested wrappers. */
export const ARC_OUTBOUND_TRANSPORT_APPLIED = Symbol.for("player-one.outboundTransportApplied");

export function withStreamRoutingKind<T extends object | undefined>(options: T, kind: RoutableKind): T {
  return { ...options, [ARC_STREAM_ROUTING_KIND]: kind } as T;
}

export function readStreamRoutingKind(options: unknown): RoutableKind | undefined {
  if (!options || typeof options !== "object") {
    return undefined;
  }
  const raw = (options as Record<symbol, unknown>)[ARC_STREAM_ROUTING_KIND];
  return typeof raw === "string" ? (raw as RoutableKind) : undefined;
}

export function stripOutboundTransportMarkers<T>(options: T): T {
  if (!options || typeof options !== "object") {
    return options;
  }
  if (!(ARC_STREAM_ROUTING_KIND in options) && !(ARC_OUTBOUND_TRANSPORT_APPLIED in options)) {
    return options;
  }
  const copy = { ...(options as Record<PropertyKey, unknown>) };
  delete copy[ARC_STREAM_ROUTING_KIND];
  delete copy[ARC_OUTBOUND_TRANSPORT_APPLIED];
  return copy as T;
}

export function isOutboundTransportApplied(options: unknown): boolean {
  return Boolean(
    options && typeof options === "object" && (options as Record<symbol, unknown>)[ARC_OUTBOUND_TRANSPORT_APPLIED],
  );
}

export type OutboundTransportFailureReason =
  | "adapter_not_registered"
  | "connection_unhealthy"
  | "missing_connection_endpoint"
  | "missing_client_token" // secret-scan-ok: enum literal, not a secret
  | "kind_not_served"
  | "unsupported_wire"
  | "virtual_account_missing"
  | "not_used_in_arc"
  | "router_connection_with_pools";

export type ResolvedVirtualTransport = {
  adapter: VirtualAccountAdapter;
  conn: AdapterConnectionContext;
  via: VirtualAccountVia;
  profileId: string;
  provider: string;
  modelId: string;
  baseUrl: string;
  api: ModelApi;
  token: string; // secret-scan-ok: type-only field
  wireModelId: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
  onResponseTrace?: (headers: ResponseHeaderInput) => ResponseTraceMeta | undefined;
  classifyError: (err: ProviderWireError) => ClassifiedProviderError;
};

export type OutboundTransportResolution =
  | { ok: true; mode: "direct" }
  | ({ ok: true; mode: "virtual" } & ResolvedVirtualTransport)
  | {
      ok: false;
      mode: "virtual";
      reason: OutboundTransportFailureReason;
      message: string;
      connectionProfileId: string;
      profileId: string;
      via: VirtualAccountVia;
      health?: AdapterConnectionHealth;
    };

export type ResolveOutboundTransportOptions = {
  api?: ModelApi;
  /** Resolved inference client bearer/key credential for the virtual account's parent connection. */
  clientToken?: string; // secret-scan-ok: type-only field
  /** Explicit parent connection base URL override (defaults to providers store / known providers / cfg). */
  baseUrl?: string;
  cfg?: PlayerOneConfig;
  /** Active account pool id for this turn (defaults to Default Pool when omitted). */
  poolId?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
  affinityKey?: string;
  onTrace?: (meta: ResponseTraceMeta) => void;
  onFailureTrace?: (trace: VirtualAccountFailureTrace) => void;
};

/** Thrown when a `via` virtual account fails closed on outbound transport resolution. */
export class OutboundTransportError extends Error {
  readonly reason: OutboundTransportFailureReason;
  readonly connectionProfileId: string;
  readonly profileId: string;
  readonly via: VirtualAccountVia;
  readonly trace?: VirtualAccountFailureTrace;

  constructor(params: {
    reason: OutboundTransportFailureReason;
    message: string;
    connectionProfileId: string;
    profileId: string;
    via: VirtualAccountVia;
    trace?: VirtualAccountFailureTrace;
  }) {
    super(params.message);
    this.name = "OutboundTransportError";
    this.reason = params.reason;
    this.connectionProfileId = params.connectionProfileId;
    this.profileId = params.profileId;
    this.via = params.via;
    this.trace = params.trace;
  }
}

function parseModelRef(modelRef: string, fallbackProvider: string): { provider: string; modelId: string } {
  const trimmed = modelRef.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    return {
      provider: trimmed.slice(0, slash).trim().toLowerCase(),
      modelId: trimmed.slice(slash + 1).trim(),
    };
  }
  return {
    provider: fallbackProvider.trim().toLowerCase(),
    modelId: trimmed,
  };
}

function inferDefaultWireApi(provider: string, kind: RoutableKind): ModelApi | undefined {
  const p = provider.trim().toLowerCase();
  if (p === "google" || p === "google-gemini-cli") {
    if (
      kind === "embedding" ||
      kind === "image-generation" ||
      kind === "video-description" ||
      kind === "pdf-reading" ||
      kind === "transcription"
    ) {
      return "google-generative-ai";
    }
  }
  if (p === "anthropic") {
    return "anthropic-messages";
  }
  if (p === "openai-codex") {
    return "openai-responses";
  }
  return undefined;
}

/**
 * Restore `/v1` when a proxied caller stripped it (e.g. `voiceApiRoot`), and rewrite
 * Gemini `/models/<id>:<op>` paths when the underlying adapter did not already rewrite them.
 */
function rewriteProxiedUrl(urlStr: string, preparedBaseUrl: string, api: ModelApi, wireModelId: string): string {
  try {
    const target = new URL(urlStr);
    const base = new URL(preparedBaseUrl);
    if (target.origin !== base.origin) {
      return urlStr;
    }
    const basePath = base.pathname.replace(/\/+$/u, "");
    if (basePath === "/v1" && !target.pathname.startsWith("/v1/") && target.pathname !== "/v1") {
      target.pathname = `/v1${target.pathname.startsWith("/") ? target.pathname : `/${target.pathname}`}`;
    }
    if (api === "google-generative-ai") {
      const encodedWire = encodeURIComponent(wireModelId);
      const updated = target.pathname.replace(
        /(\/models\/)([^/:]+)(:[^/]+)?$/u,
        (full: string, lead: string, id: string, op?: string) => {
          if (id === encodedWire || decodeURIComponent(id) === wireModelId) {
            return full;
          }
          return `${lead}${encodedWire}${op ?? ""}`;
        },
      );
      target.pathname = updated;
    }
    return target.href;
  } catch {
    return urlStr;
  }
}

/**
 * Rewrite `model` in a JSON request body (including Gemini `:batchEmbedContents`
 * `requests[].model` entries) so an unprefixed model id never leaves Arc on a virtual wire.
 */
function rewriteProxiedJsonBody(body: unknown, wireModelId: string, api: ModelApi): string | undefined {
  if (typeof body !== "string" || !body.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    let changed = false;
    const next: Record<string, unknown> = { ...obj };
    if (typeof obj.model === "string" && obj.model !== wireModelId) {
      next.model =
        api === "google-generative-ai" && obj.model.startsWith("models/")
          ? obj.model === `models/${wireModelId}`
            ? obj.model
            : `models/${wireModelId}`
          : wireModelId;
      if (next.model !== obj.model) {
        changed = true;
      }
    }
    if (api === "google-generative-ai" && Array.isArray(obj.requests)) {
      const targetModelPath = `models/${wireModelId}`;
      const rewrittenRequests = obj.requests.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return item;
        }
        const rec = item as Record<string, unknown>;
        if (typeof rec.model === "string" && rec.model !== targetModelPath) {
          changed = true;
          return { ...rec, model: targetModelPath };
        }
        return item;
      });
      if (changed) {
        next.requests = rewrittenRequests;
      }
    }
    return changed ? JSON.stringify(next) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Thin adapter-wrapped `fetch` used by HTTP tool adapters: rewrites JSON body and Gemini
 * URL paths, preserves `/v1` when proxied, captures `X-CPA-TRACE-ID`, and records redacted
 * structured failure traces via `adapter.classifyError`.
 */
export function createOutboundTransportFetch(params: {
  adapter: VirtualAccountAdapter;
  conn: AdapterConnectionContext;
  via: VirtualAccountVia;
  profileId: string;
  modelId: string;
  prepared: PreparedProviderRequest;
  modelServedByAccount?: boolean;
  onTrace?: (meta: ResponseTraceMeta) => void;
  onFailureTrace?: (trace: VirtualAccountFailureTrace) => void;
}): typeof fetch {
  const { adapter, conn, via, profileId, modelId, prepared } = params;
  // Use the underlying connection fetch directly: this wrapper owns all URL/body
  // rewriting (preserving Gemini `models/` prefixes and `requests[].model`), trace
  // capture, and failure-trace recording so adapter-internal rewriting wrappers cannot
  // double-rewrite or strip `models/` prefixes.
  const delegateFetch = conn.fetchFn ?? fetch;

  return (async (input: string | URL | Request, init?: RequestInit) => {
    let nextInput = input;
    let nextInit = init;
    if (typeof input === "string") {
      nextInput = rewriteProxiedUrl(input, prepared.baseUrl, prepared.api, prepared.wireModelId);
    } else if (input instanceof URL) {
      nextInput = new URL(rewriteProxiedUrl(input.href, prepared.baseUrl, prepared.api, prepared.wireModelId));
    } else if (typeof Request !== "undefined" && input instanceof Request) {
      const rewrittenUrl = rewriteProxiedUrl(input.url, prepared.baseUrl, prepared.api, prepared.wireModelId);
      const contentType = input.headers.get("content-type")?.toLowerCase() ?? "";
      let rewrittenReqBody: string | undefined;
      if (init?.body === undefined && contentType.includes("application/json") && input.body !== null) {
        try {
          rewrittenReqBody = rewriteProxiedJsonBody(await input.clone().text(), prepared.wireModelId, prepared.api);
        } catch {
          rewrittenReqBody = undefined;
        }
      }
      if (rewrittenReqBody !== undefined) {
        nextInput = new Request(rewrittenUrl, {
          method: input.method,
          headers: input.headers,
          body: rewrittenReqBody,
          signal: input.signal,
        });
      } else if (rewrittenUrl !== input.url) {
        nextInput = new Request(rewrittenUrl, input);
      }
    }
    if (init?.body !== undefined) {
      const rewritten = rewriteProxiedJsonBody(init.body, prepared.wireModelId, prepared.api);
      if (rewritten !== undefined) {
        nextInit = { ...init, body: rewritten };
      }
    }

    let response: Response;
    try {
      response = await delegateFetch(nextInput, nextInit);
    } catch (error) {
      const classified = adapter.classifyError(conn, via, {
        networkError: true,
        message: error instanceof Error ? error.message : String(error),
        modelId,
        profileId,
        modelServedByAccount: params.modelServedByAccount,
        ...(conn.now ? { now: conn.now() } : {}),
      });
      const recorded = recordVirtualAccountFailureTrace(classified.trace, {
        secrets: [prepared.token], // secret-scan-ok: runtime credential passed for redaction
      });
      params.onFailureTrace?.(recorded);
      throw error;
    }

    const trace = prepared.onResponseTrace?.(response.headers);
    if (trace) {
      params.onTrace?.({ ...trace, status: response.status });
    }

    if (!response.ok) {
      let errorExcerpt = "";
      try {
        errorExcerpt = await response.clone().text();
      } catch {
        // Ignore unreadable clone; status and headers still classify cleanly.
      }
      const classified = adapter.classifyError(conn, via, {
        status: response.status,
        message: errorExcerpt || response.statusText,
        headers: response.headers,
        modelId,
        profileId,
        modelServedByAccount: params.modelServedByAccount,
        ...(conn.now ? { now: conn.now() } : {}),
      });
      const recorded = recordVirtualAccountFailureTrace(classified.trace, {
        secrets: [prepared.token], // secret-scan-ok: runtime credential passed for redaction
      });
      params.onFailureTrace?.(recorded);
    }

    return response;
  }) as typeof fetch;
}

/**
 * Single outbound transport choke-point for all 13 routing kinds and endpoint-routed
 * harness proxies (D-1203 §3).
 *
 * Inspects `profile.via` on `store.profiles[profileId]`. Direct accounts return
 * `{ ok: true, mode: "direct" }` with zero work. Virtual accounts resolve their
 * registered `VirtualAccountAdapter`, check `adapter.connectionHealth`, and invoke
 * `adapter.prepareRequest` once — failing closed whenever the adapter is missing,
 * unhealthy, or returns `null` for an unsupported wire so Arc never sends an unprefixed
 * call to a router's unpinned pool.
 */
/**
 * A `<provider>:via:<adapter>:<prefix>` id whose router credential is not in the store, or holds a key that is
 * not a direct sign-in. The only key such a call can carry is the router connection's client key: it fails
 * closed, never going direct to the upstream provider (T-1206: a5's router key reached api.anthropic.com once
 * after a boot dropped the account). A direct sign-in stored under such an id (a takeover from before #999)
 * is a direct account and stays direct.
 */
function missingRouterAccount(
  profileId: string,
  profile: AuthProfileStore["profiles"][string] | undefined,
): OutboundTransportResolution | undefined {
  const parsed = parseVirtualAccountProfileId(profileId);
  if (!parsed) {
    return undefined;
  }
  if (profile && (profile.type === "oauth" || profile.type === "token")) {
    return undefined;
  }
  return {
    ok: false,
    mode: "virtual",
    reason: "virtual_account_missing",
    message: `The router account ${accountRefForReader(profileId)} isn't available right now; it was not sent anywhere.`,
    connectionProfileId: `${parsed.adapter}:default`,
    profileId,
    via: {
      adapter: parsed.adapter,
      connectionProfileId: `${parsed.adapter}:default`,
      prefix: parsed.prefix,
      ref: "",
      label: parsed.adapter,
    },
  };
}

/**
 * An unprefixed call to a router connection (`cliproxy:default`) while an account behind it is off in Arc: the router
 * would choose among every account it holds, that one included, so the call is refused here and sent nowhere (Use in
 * Arc 03 row 7). The verdict already keeps the connection out of every order; this is the last line.
 */
function routerPoolOffInArc(store: AuthProfileStore, profileId: string): OutboundTransportResolution | undefined {
  if (!routerPoolReachesAccountOffInArc(store, profileId)) {
    return undefined;
  }
  const adapter = store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? profileId;
  return {
    ok: false,
    mode: "virtual",
    reason: "not_used_in_arc",
    message: `${accountRefForReader(profileId)} reaches every account on its router, and one of them is not used in Arc, so this call was not sent. Pick a model through one of the router's accounts instead.`,
    connectionProfileId: profileId,
    profileId,
    via: { adapter, connectionProfileId: profileId, prefix: "", ref: "", label: adapter },
  };
}

/**
 * Whether a router connection's plain pool (`cliproxy:default`, unprefixed calls) could reach an account outside
 * the turn's active pool (including an unplaced copy), or the active pool cannot be read (fail closed).
 *
 * Returns false when `connectionProfileId` is not a router connection, when the install has no account pools at all
 * (readable `routing.db` with no Default Pool row and no named `poolId`), or when every virtual account behind
 * `connectionProfileId` belongs to the turn's active pool (e.g., a single-pool install where Default holds every
 * router copy).
 */
export function routerPoolReachesAccountOutsidePool(
  store: AuthProfileStore,
  connectionProfileId: string,
  poolId?: string,
): boolean {
  if (!isRouterConnectionAccount(store, connectionProfileId)) {
    return false;
  }
  const requestedPoolId = poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
  const isNamedOrUnreadable = isHardPoolFenceId(requestedPoolId);
  if (!isRoutingStoreAvailable()) {
    return true;
  }
  let pool: AccountPool | undefined;
  try {
    pool = readAccountPool(requestedPoolId);
  } catch {
    return true;
  }
  if (!pool) {
    return isNamedOrUnreadable;
  }
  return routerPoolReachesAccountOutsideMembers(store, connectionProfileId, new Set(pool.accountOrder));
}

/**
 * An unprefixed call to a router connection (`cliproxy:default`) when the router holds an account outside
 * the turn's active pool (or when the active pool cannot be read): the router would pick among every account
 * behind it, crossing pool boundaries or reaching an unplaced copy. Single-pool installs whose Default Pool
 * holds every one of the router's accounts, and pool-less installs, stay allowed.
 */
function routerPoolRefusedWithPools(
  store: AuthProfileStore,
  profileId: string,
  poolId?: string,
): OutboundTransportResolution | undefined {
  if (!routerPoolReachesAccountOutsidePool(store, profileId, poolId)) {
    return undefined;
  }
  const adapter = store.profiles[profileId]?.provider ?? profileId.split(":")[0] ?? profileId;
  return {
    ok: false,
    mode: "virtual",
    reason: "router_connection_with_pools",
    message: `${accountRefForReader(profileId)} reaches every account on its router across pools, so this call was not sent. Pick a model through one of the router's accounts instead.`,
    connectionProfileId: profileId,
    profileId,
    via: { adapter, connectionProfileId: profileId, prefix: "", ref: "", label: adapter },
  };
}

export function resolveOutboundTransport(
  store: AuthProfileStore | undefined,
  profileId: string | undefined,
  modelRef: string,
  kind: RoutableKind,
  options?: ResolveOutboundTransportOptions,
): OutboundTransportResolution {
  const trimmedProfileId = profileId?.trim();
  if (!store || !trimmedProfileId) {
    return { ok: true, mode: "direct" };
  }
  const profile = store.profiles[trimmedProfileId];
  if (!profile || !isVirtualAccountCredential(profile)) {
    const missing = missingRouterAccount(trimmedProfileId, profile);
    return (
      missing ??
      routerPoolOffInArc(store, trimmedProfileId) ??
      routerPoolRefusedWithPools(store, trimmedProfileId, options?.poolId) ?? { ok: true, mode: "direct" }
    );
  }
  const via = profile.via;
  const fail = (
    reason: OutboundTransportFailureReason,
    message: string,
    health?: AdapterConnectionHealth,
  ): OutboundTransportResolution => ({
    ok: false,
    mode: "virtual",
    reason,
    message,
    connectionProfileId: via.connectionProfileId,
    profileId: trimmedProfileId,
    via,
    ...(health ? { health } : {}),
  });

  const adapter = getVirtualAccountAdapter(via.adapter);
  if (!adapter) {
    return fail(
      "adapter_not_registered",
      `Virtual account adapter "${via.adapter}" is not registered for ${accountRefForReader(trimmedProfileId)}.`,
    );
  }

  const now = options?.now?.() ?? Date.now();
  const health = adapter.connectionHealth(via.connectionProfileId, now);
  if (!health.healthy) {
    return fail(
      "connection_unhealthy",
      `Router connection ${accountRefForReader(via.connectionProfileId)} is temporarily unavailable (${health.reason}).`,
      health,
    );
  }

  if (!profile.servedKinds.includes(kind)) {
    // The label is the operator's own name for the router, so it is worded for the reader as an account's name is.
    const router = refusalMayNameAccounts(undefined) ? via.label : via.adapter;
    return fail(
      "kind_not_served",
      `Virtual account ${accountRefForReader(trimmedProfileId)} does not serve routing kind "${kind}" over ${router}.`,
    );
  }

  const parentProfile = store.profiles[via.connectionProfileId];
  const parentMatchesAdapter = (() => {
    if (!parentProfile) {
      return true;
    }
    if (parentProfile.type !== "api_key" || isVirtualAccountCredential(parentProfile)) {
      return false;
    }
    const wantAdapter = via.adapter.trim().toLowerCase();
    const parentProv = parentProfile.provider.trim().toLowerCase();
    if (parentProv === wantAdapter) {
      return true;
    }
    try {
      const rec = getProvider(parentProv);
      if (rec?.type?.trim().toLowerCase() === wantAdapter) {
        return true;
      }
      if (rec?.type && getVirtualAccountAdapter(rec.type)?.id?.trim().toLowerCase() === wantAdapter) {
        return true;
      }
    } catch {
      // Providers store may be unavailable in isolated tests.
    }
    return getVirtualAccountAdapter(parentProv)?.id?.trim().toLowerCase() === wantAdapter;
  })();
  if (!parentMatchesAdapter) {
    return fail(
      "missing_client_token",
      `Router connection ${accountRefForReader(via.connectionProfileId)} is not a ${via.adapter} router connection for ${accountRefForReader(trimmedProfileId)}; this call was not sent.`,
    );
  }
  const parentProvider = parentProfile?.provider ?? via.adapter;
  const baseUrl = options?.baseUrl?.trim() || resolveConnectionBaseUrl(parentProvider, options?.cfg);
  if (!baseUrl) {
    return fail(
      "missing_connection_endpoint",
      `Router connection ${accountRefForReader(via.connectionProfileId)} has no configured base URL.`,
    );
  }

  const parentKey =
    parentProfile?.type === "api_key" && !isVirtualAccountCredential(parentProfile)
      ? parentProfile.key?.trim()
      : undefined;
  const heldAuth = options?.clientToken?.trim() || parentKey || profile.key?.trim(); // secret-scan-ok: runtime credential
  // A run that resolved its key before a rotation still holds the retired one: on the same router it sends the
  // current key instead (T-1206); after a move to a different router it fails closed so the old router's key never
  // reaches the new router (T-1212).
  const keyState = resolveRouterKeyState(heldAuth, via.connectionProfileId);
  if (keyState.status === "retired_no_successor") {
    return fail(
      "missing_client_token",
      `Router connection ${accountRefForReader(via.connectionProfileId)}'s previous client key was retired when the router changed; this call was not sent.`,
    );
  }
  const clientAuth = keyState.status === "swapped" ? keyState.currentKey : heldAuth;
  if (!clientAuth) {
    return fail(
      "missing_client_token",
      `Router connection ${accountRefForReader(via.connectionProfileId)} has no resolved client credential for ${accountRefForReader(trimmedProfileId)}.`,
    );
  }
  // The key goes to this connection alone, whatever path later carries it (bound-credential-guard.ts).
  bindRouterCredentialOfProfile({ store, profileId: trimmedProfileId, value: clientAuth, cfg: options?.cfg });

  const { provider, modelId } = parseModelRef(modelRef, profile.provider);
  const conn: AdapterConnectionContext = {
    connectionProfileId: via.connectionProfileId,
    providerId: parentProvider,
    baseUrl,
    clientToken: clientAuth, // secret-scan-ok: runtime credential
    ...(options?.fetchFn ? { fetchFn: options.fetchFn } : {}),
    ...(options?.now ? { now: options.now } : {}),
  };

  const wireApi = options?.api ?? inferDefaultWireApi(provider, kind);
  const req: OutboundProviderRequest = {
    provider,
    modelId,
    kind,
    ...(wireApi ? { api: wireApi } : {}),
    ...(profile.wireModelIds ? { wireModelIds: profile.wireModelIds } : {}),
    ...(options?.affinityKey ? { affinityKey: options.affinityKey } : {}),
  };

  const prepared = adapter.prepareRequest(conn, via, req);
  if (!prepared) {
    return fail(
      "unsupported_wire",
      `Adapter "${via.adapter}" does not support routing kind "${kind}" for ${provider}/${modelId || "*"}` +
        ` on api ${wireApi ?? "(none)"} (${accountRefForReader(trimmedProfileId)}).`,
    );
  }

  const modelServedByAccount =
    profile.display?.status !== "not_serving" &&
    (profile.servedModels.length === 0 || profile.servedModels.includes(modelId));
  const wrappedFetch = createOutboundTransportFetch({
    adapter,
    conn,
    via,
    profileId: trimmedProfileId,
    modelId,
    prepared,
    modelServedByAccount,
    onTrace: options?.onTrace,
    onFailureTrace: options?.onFailureTrace,
  });

  return {
    ok: true,
    mode: "virtual",
    adapter,
    conn,
    via,
    profileId: trimmedProfileId,
    provider,
    modelId,
    baseUrl: prepared.baseUrl,
    api: prepared.api,
    token: prepared.token, // secret-scan-ok: resolved runtime credential
    wireModelId: prepared.wireModelId,
    headers: prepared.headers,
    fetch: wrappedFetch,
    onResponseTrace: prepared.onResponseTrace,
    classifyError: (err: ProviderWireError) =>
      adapter.classifyError(conn, via, {
        ...err,
        modelId: err.modelId ?? modelId,
        profileId: err.profileId ?? trimmedProfileId,
        modelServedByAccount: err.modelServedByAccount ?? modelServedByAccount,
        ...(conn.now && err.now === undefined ? { now: conn.now() } : {}),
      }),
  };
}

type PayloadHook = (payload: unknown, model: { id: string }) => unknown;
type ResponseHook = (response: { headers?: ResponseHeaderInput; status?: number }, model: unknown) => unknown;

function stripPrefixFromEchoedModel(echoed: string, prefix: string): string {
  const lead = `${prefix}/`;
  return echoed.startsWith(lead) ? echoed.slice(lead.length) : echoed;
}

const EXPLICIT_NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ECONNABORTED",
  "EPIPE",
  "EAI_AGAIN",
]);

const EXPLICIT_NETWORK_ERROR_RE =
  /\b(?:econnrefused|econnreset|etimedout|esockettimedout|enotfound|ehostunreach|ehostdown|enetunreach|econnaborted|epipe|eai_again|fetch\s+failed|socket\s+hang\s+up|connection\s+refused|connection\s+reset|network\s+error|network\s+request\s+failed|err_connection_refused)\b/iu;

function extractHttpStatusFromMessage(message: string | undefined): number | undefined {
  if (typeof message !== "string") {
    return undefined;
  }
  const leading = /^(?:http(?:\/[\d.]+)?\s+)?(\d{3})(?:\s*[:\-–]|\s+(?=\S))/iu.exec(message.trim());
  if (!leading?.[1]) {
    return undefined;
  }
  const code = Number(leading[1]);
  return code >= 400 && code <= 599 ? code : undefined;
}

function parseErrorStatus(error: unknown, depth = 0): number | undefined {
  if (depth > 3) {
    return undefined;
  }
  if (typeof error === "string") {
    return extractHttpStatusFromMessage(error);
  }
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const rec = error as { status?: unknown; statusCode?: unknown; error?: unknown; cause?: unknown; message?: unknown };
  const status = rec.status ?? rec.statusCode;
  if (typeof status === "number" && Number.isFinite(status)) {
    return status;
  }
  const nested =
    (rec.error ? parseErrorStatus(rec.error, depth + 1) : undefined) ??
    (rec.cause ? parseErrorStatus(rec.cause, depth + 1) : undefined);
  if (nested !== undefined) {
    return nested;
  }
  return typeof rec.message === "string" ? extractHttpStatusFromMessage(rec.message) : undefined;
}

function isExplicitTransportNetworkError(error: unknown, message: string | undefined, depth = 0): boolean {
  if (error instanceof OutboundTransportError || depth > 3) {
    return false;
  }
  if (error && typeof error === "object") {
    const rec = error as { code?: unknown; cause?: unknown };
    if (typeof rec.code === "string" && EXPLICIT_NETWORK_ERROR_CODES.has(rec.code.trim().toUpperCase())) {
      return true;
    }
    if (rec.cause && isExplicitTransportNetworkError(rec.cause, undefined, depth + 1)) {
      return true;
    }
  }
  return typeof message === "string" && EXPLICIT_NETWORK_ERROR_RE.test(message);
}

function parseErrorHeaders(error: unknown): ResponseHeaderInput | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const headers = (error as { headers?: unknown }).headers;
  if (headers instanceof Headers) {
    return headers;
  }
  if (headers && typeof headers === "object" && !Array.isArray(headers)) {
    return headers as Readonly<Record<string, string | string[] | undefined>>;
  }
  return undefined;
}

export type StreamOutboundTransportContext = {
  store?: AuthProfileStore;
  agentDir?: string;
  profileId?: string;
  poolId?: string;
  kind?: RoutableKind;
  cfg?: PlayerOneConfig;
  baseUrl?: string;
  now?: () => number;
  onTrace?: (meta: ResponseTraceMeta) => void;
  onFailureTrace?: (trace: VirtualAccountFailureTrace) => void;
  onOutboundTransportError?: (error: OutboundTransportError) => void;
};

type StreamCallOptionsLike = {
  apiKey?: string;
  headers?: Record<string, string>;
  onPayload?: PayloadHook;
  onResponse?: ResponseHook;
  [key: string]: unknown;
  [key: symbol]: unknown;
};

/**
 * Prepare a single SDK / `pi-ai` stream invocation through `resolveOutboundTransport`.
 * Returns `{ handled: false }` for direct accounts or already-wrapped calls; fails closed
 * by throwing `OutboundTransportError` if a virtual account cannot be prepared.
 */
export function prepareOutboundStreamCall<
  TModel extends Model<Api>,
  TOptions extends StreamCallOptionsLike | undefined,
>(
  model: TModel,
  options: TOptions,
  ctx: StreamOutboundTransportContext = {},
):
  | { handled: false }
  | {
      handled: true;
      model: TModel;
      options: TOptions;
      transport: ResolvedVirtualTransport;
      readLastTrace: () => ResponseTraceMeta | undefined;
      readLastResponse?: () => { status?: number; headers?: ResponseHeaderInput } | undefined;
    } {
  if (isOutboundTransportApplied(options)) {
    return { handled: false };
  }
  const profileId = ctx.profileId?.trim() || readStreamAuthProfileId(options);
  if (!profileId) {
    return { handled: false };
  }
  let store = ctx.store;
  if (!store) {
    try {
      store = ensureAuthProfileStore(ctx.agentDir, { allowKeychainPrompt: false });
    } catch {
      // Unreadable store: a router-shaped id cannot be checked, so it is not sent direct either.
      store = { version: 1, profiles: {} };
    }
  }
  const kind = ctx.kind ?? readStreamRoutingKind(options) ?? "chat";
  // A custom api that only shapes the request and hands it on to a stock wire
  // (a one-shot call's shaper, simple-completion-transport.ts) is asked for by
  // that wire: no adapter knows the custom name. The call keeps its custom api
  // below, so its shaping still runs, and its inner call goes out on this
  // transport, already applied.
  const handsOnTo = customApiWire(model.api);
  const wireApi = (handsOnTo ?? model.api) as ModelApi;
  const resolved = resolveOutboundTransport(store, profileId, `${model.provider}/${model.id}`, kind, {
    api: wireApi,
    clientToken: options?.apiKey, // secret-scan-ok: runtime credential passed through
    baseUrl: ctx.baseUrl,
    cfg: ctx.cfg,
    ...(ctx.poolId ? { poolId: ctx.poolId } : {}),
    now: ctx.now,
    onTrace: ctx.onTrace,
    onFailureTrace: ctx.onFailureTrace,
  });
  if (resolved.ok && resolved.mode === "direct") {
    return { handled: false };
  }
  const failClosed = (failure: {
    reason: OutboundTransportFailureReason;
    message: string;
    connectionProfileId: string;
    profileId: string;
    via: VirtualAccountVia;
  }): never => {
    const trace = recordVirtualAccountFailureTrace({
      connectionProfileId: failure.connectionProfileId,
      profileId: failure.profileId,
      viaRef: failure.via.ref,
      modelId: model.id,
      upstreamError: sanitizeFailureTraceText(failure.message),
    });
    ctx.onFailureTrace?.(trace);
    const error = new OutboundTransportError({ ...failure, trace });
    ctx.onOutboundTransportError?.(error);
    throw error;
  };
  if (!resolved.ok) {
    return failClosed(resolved);
  }
  // The shaped request is built for its wire; the adapter answering on another
  // wire would send it in a shape the router cannot read. Fail closed, naming why.
  if (handsOnTo && resolved.api !== handsOnTo) {
    return failClosed({
      reason: "unsupported_wire",
      message:
        `Virtual account ${accountRefForReader(resolved.profileId)} cannot carry ${model.provider}/${model.id}: its one-shot request ` +
        `is shaped for the ${handsOnTo} wire (api ${model.api}), but adapter "${resolved.via.adapter}" ` +
        `serves it on ${resolved.api}.`,
      connectionProfileId: resolved.via.connectionProfileId,
      profileId: resolved.profileId,
      via: resolved.via,
    });
  }

  let lastTrace: ResponseTraceMeta | undefined;
  let lastResponse: { status?: number; headers?: ResponseHeaderInput } | undefined;
  const outerPayload = options?.onPayload;
  const outerResponse = options?.onResponse;
  const nextModel: TModel = {
    ...model,
    baseUrl: resolved.baseUrl,
    // A shaping custom api stays itself so its shaper runs; it hands on to `resolved.api` (checked above).
    api: handsOnTo ? model.api : resolved.api,
  };
  const mergedHeaders: Record<string, string> = {
    ...options?.headers,
    ...resolved.headers,
  };
  const nextOptions = {
    ...options,
    apiKey: resolved.token, // secret-scan-ok: resolved runtime credential
    headers: mergedHeaders,
    [ARC_OUTBOUND_TRANSPORT_APPLIED]: true,
    onPayload: async (payload: unknown, currentModel: { id: string }) => {
      const returned = await outerPayload?.(payload, currentModel);
      const target = returned !== undefined ? returned : payload;
      if (target && typeof target === "object" && !Array.isArray(target)) {
        const body = target as { model?: unknown };
        if (typeof body.model === "string" && (body.model === currentModel.id || body.model === model.id)) {
          body.model = resolved.wireModelId;
        }
      }
      return returned;
    },
    onResponse: async (response: { headers?: ResponseHeaderInput; status?: number }, currentModel: unknown) => {
      await outerResponse?.(response, currentModel);
      if (response && (response.status !== undefined || response.headers !== undefined)) {
        lastResponse = {
          ...(response.status !== undefined ? { status: response.status } : {}),
          ...(response.headers !== undefined ? { headers: response.headers } : {}),
        };
      }
      if (response?.headers && resolved.onResponseTrace) {
        const meta = resolved.onResponseTrace(response.headers);
        if (meta) {
          lastTrace = { ...meta, ...(response.status !== undefined ? { status: response.status } : {}) };
          ctx.onTrace?.(lastTrace);
        }
      }
    },
  } as TOptions;

  return {
    handled: true,
    model: nextModel,
    options: nextOptions,
    transport: resolved,
    readLastTrace: () => lastTrace,
    readLastResponse: () => lastResponse,
  };
}

type EventStreamLike = {
  result?: () => Promise<unknown>;
  [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
};

/**
 * Decorate a stream produced through a virtual transport so echoed `prefix/model`
 * values are stripped back to canonical model ids, successful traces attach cleanly,
 * and failed turns record redacted structured failure traces.
 */
export function decorateVirtualTransportStream<TStream>(
  stream: TStream,
  params: {
    transport: ResolvedVirtualTransport;
    readLastTrace: () => ResponseTraceMeta | undefined;
    readLastResponse?: () => { status?: number; headers?: ResponseHeaderInput } | undefined;
    onFailureTrace?: (trace: VirtualAccountFailureTrace) => void;
  },
): TStream {
  const { transport, readLastTrace, readLastResponse, onFailureTrace } = params;
  let failureRecorded = false;

  const recordStreamError = (err: {
    status?: number;
    message?: string;
    headers?: ResponseHeaderInput;
    networkError?: boolean;
  }) => {
    if (failureRecorded) {
      return;
    }
    failureRecorded = true;
    const lastTrace = readLastTrace();
    const lastResponse = readLastResponse?.();
    const status = err.status ?? lastTrace?.status ?? lastResponse?.status ?? extractHttpStatusFromMessage(err.message);
    const classified = transport.classifyError({
      status,
      message: err.message,
      headers:
        err.headers ??
        lastResponse?.headers ??
        (lastTrace?.traceId ? { "x-cpa-trace-id": lastTrace.traceId } : undefined),
      networkError: err.networkError === true && status === undefined,
    });
    const merged: VirtualAccountFailureTrace = {
      ...classified.trace,
      ...(lastTrace?.traceId && !classified.trace.traceId ? { traceId: lastTrace.traceId } : {}),
    };
    const recorded = recordVirtualAccountFailureTrace(merged, {
      secrets: [transport.token], // secret-scan-ok: runtime credential passed for redaction
    });
    onFailureTrace?.(recorded);
  };

  const recordThrownStreamError = (error: unknown) => {
    if (error instanceof OutboundTransportError) {
      return;
    }
    const status = parseErrorStatus(error);
    const message = error instanceof Error ? error.message : String(error);
    recordStreamError({
      status,
      headers: parseErrorHeaders(error),
      message,
      networkError: status === undefined && isExplicitTransportNetworkError(error, message),
    });
  };

  const normalizeMessage = (message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return;
    }
    const typed = message as {
      responseModel?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
      routerTrace?: unknown;
    };
    if (typeof typed.responseModel === "string") {
      typed.responseModel = stripPrefixFromEchoedModel(typed.responseModel, transport.via.prefix);
    }
    const lastTrace = readLastTrace();
    if (lastTrace?.authIndex && lastTrace.requestId && !typed.routerTrace) {
      typed.routerTrace = { authIndex: lastTrace.authIndex, requestId: lastTrace.requestId };
    }
    if (typed.stopReason === "error") {
      const errorMessage = typeof typed.errorMessage === "string" ? typed.errorMessage : "provider stream error";
      const status = extractHttpStatusFromMessage(errorMessage);
      recordStreamError({
        status,
        message: errorMessage,
        networkError: status === undefined && isExplicitTransportNetworkError(undefined, errorMessage),
      });
    }
  };

  const wrapObject = <S>(value: S): S => {
    if (!value || typeof value !== "object") {
      return value;
    }
    const target = value as EventStreamLike;
    if (typeof target.result === "function") {
      const originalResult = target.result.bind(target);
      target.result = async () => {
        try {
          const message = await originalResult();
          normalizeMessage(message);
          return message;
        } catch (error) {
          recordThrownStreamError(error);
          throw error;
        }
      };
    }
    const iterate = target[Symbol.asyncIterator];
    if (typeof iterate === "function") {
      const originalIterator = iterate.bind(target);
      target[Symbol.asyncIterator] = function () {
        const iterator = originalIterator();
        return {
          async next() {
            try {
              const step = await iterator.next();
              if (!step.done && step.value && typeof step.value === "object") {
                const event = step.value as { type?: unknown; message?: unknown; error?: unknown };
                if (event.type === "done") {
                  normalizeMessage(event.message);
                } else if (event.type === "error") {
                  normalizeMessage(event.error);
                }
              }
              return step;
            } catch (error) {
              recordThrownStreamError(error);
              throw error;
            }
          },
          async return(val?: unknown) {
            return iterator.return?.(val) ?? { done: true as const, value: undefined };
          },
          async throw(err?: unknown) {
            return iterator.throw?.(err) ?? { done: true as const, value: undefined };
          },
        };
      };
    }
    return value;
  };

  if (stream instanceof Promise) {
    return stream.then(wrapObject, (error: unknown) => {
      recordThrownStreamError(error);
      throw error;
    }) as unknown as TStream;
  }
  return wrapObject(stream);
}

/**
 * Shared SDK / `pi-ai` stream wrapper hook for chat, compaction, btw, simple-completion,
 * image description, video description, PDF reading, account probe, and decisions.
 */
export function createOutboundTransportStreamWrapper(
  baseStreamFn: StreamFn,
  ctx: StreamOutboundTransportContext = {},
): StreamFn {
  return (model, context, options) => {
    const prepared = prepareOutboundStreamCall(model, options as StreamCallOptionsLike | undefined, ctx);
    if (!prepared.handled) {
      // A call on the router connection itself carries its own key: a retired one is swapped (router-key-rotation.ts).
      return baseStreamFn(model, context, swapRetiredRouterKey(options));
    }
    try {
      const stream = baseStreamFn(prepared.model, context, prepared.options as Parameters<StreamFn>[2]);
      return decorateVirtualTransportStream(stream, {
        transport: prepared.transport,
        readLastTrace: prepared.readLastTrace,
        readLastResponse: prepared.readLastResponse,
        onFailureTrace: ctx.onFailureTrace,
      });
    } catch (error) {
      if (error instanceof OutboundTransportError) {
        throw error;
      }
      const status = parseErrorStatus(error);
      const message = error instanceof Error ? error.message : String(error);
      const classified = prepared.transport.classifyError({
        status,
        headers: parseErrorHeaders(error),
        message,
        networkError: status === undefined && isExplicitTransportNetworkError(error, message),
      });
      const recorded = recordVirtualAccountFailureTrace(classified.trace, {
        secrets: [prepared.transport.token], // secret-scan-ok: runtime credential passed for redaction
      });
      ctx.onFailureTrace?.(recorded);
      throw error;
    }
  };
}
