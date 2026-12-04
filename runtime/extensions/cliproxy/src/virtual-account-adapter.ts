import type { ModelApi } from "player-one/plugin-sdk/provider-models";
import type { ProviderUsageSnapshot } from "player-one/plugin-sdk/provider-usage";
import { parseCliProxyTraceId } from "player-one/plugin-sdk/router-provider";
import {
  guardRouterManagementFetch,
  routerManagementHeldUntil,
  type AdapterConnectionContext,
  type AdapterConnectionHealth,
  type ClassifiedProviderError,
  type NameAccountsResult,
  type OutboundProviderRequest,
  type PreparedProviderRequest,
  type ProviderWireError,
  type ResponseHeaderInput,
  type ResponseTraceMeta,
  type VirtualAccountAdapter,
  type VirtualAccountSnapshot,
  type VirtualAccountVia,
} from "player-one/plugin-sdk/virtual-account-adapter";
import { readCliProxyManagement } from "./management-read.js";
import { assignCliProxyAccountPrefixes } from "./management-write.js";
import { fetchCliProxyAccountUsageSnapshot } from "./vendor-usage.js";
import {
  classifyCliProxyWireError,
  clearCliProxyConnectionHealth,
  getCliProxyConnectionHealth,
  readHeaderCaseInsensitive,
  recordCliProxyManagementHold,
} from "./virtual-account-errors.js";
import {
  allocateCliProxyOpaquePrefixes,
  normalizeCliProxyCredentialsToSnapshots,
  resolveCliProxyVendorUsageType,
} from "./virtual-account-mapping.js";
import { buildCliProxyWireBaseUrls, CLIPROXY_PROVIDER_ID, normalizeCliProxyRootUrl } from "./wires.js";

export const CLIPROXY_ADAPTER_LABEL = "CLIProxyAPI";
const DEFAULT_MANAGEMENT_TIMEOUT_MS = 15_000;

/** Routing kinds CLIProxyAPI does not proxy (fail closed in `prepareRequest`). */
const UNSUPPORTED_PROXY_KINDS = new Set<OutboundProviderRequest["kind"]>([
  "web-search",
  "live-voice",
  "call-listening",
  "realtime",
  "spoken-replies",
  "transcription",
]);

/** Proprietary third-party providers whose endpoints CLIProxyAPI does not proxy. */
const UNSUPPORTED_PROPRIETARY_PROVIDERS = new Set([
  "elevenlabs",
  "deepgram",
  "brave",
  "tavily",
  "exa",
  "assemblyai",
  "cartesia",
  "playht",
  "twilio",
  "telnyx",
]);

/** Per-connection serial queue ensuring `fetchAccountUsage` runs at concurrency 1 per router. */
const usageQueueByConnection = new Map<string, Promise<unknown>>();

async function enqueueConnectionUsage<T>(connectionProfileId: string, work: () => Promise<T>): Promise<T> {
  const key = connectionProfileId.trim().toLowerCase();
  const prev = usageQueueByConnection.get(key) ?? Promise.resolve();
  const run = prev.then(work, work);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  usageQueueByConnection.set(key, tail);
  try {
    return await run;
  } finally {
    if (usageQueueByConnection.get(key) === tail) {
      usageQueueByConnection.delete(key);
    }
  }
}

function resolveGuardedManagementFetch(conn: AdapterConnectionContext): {
  fetchFn: typeof fetch;
  heldUntil: () => number | undefined;
} {
  if (conn.managementFetch) {
    return {
      fetchFn: conn.managementFetch,
      heldUntil:
        conn.managementHeldUntil ??
        (() =>
          conn.managementToken
            ? routerManagementHeldUntil(conn.providerId, conn.managementToken, conn.now?.())
            : undefined),
    };
  }
  const baseFetch = conn.fetchFn ?? fetch;
  if (!conn.managementToken) {
    return { fetchFn: baseFetch, heldUntil: () => undefined };
  }
  return guardRouterManagementFetch({
    provider: conn.providerId,
    managementKey: conn.managementToken,
    fetchFn: baseFetch,
    ...(conn.now ? { now: conn.now } : {}),
  });
}

function resolveManagementRoot(conn: AdapterConnectionContext): string | undefined {
  return conn.managementRoot?.trim() || normalizeCliProxyRootUrl(conn.baseUrl);
}

function pickOutboundWireApi(req: OutboundProviderRequest): ModelApi | null {
  const provider = req.provider.trim().toLowerCase();
  if (UNSUPPORTED_PROPRIETARY_PROVIDERS.has(provider) || UNSUPPORTED_PROXY_KINDS.has(req.kind)) {
    return null;
  }
  if (provider === "google-antigravity") {
    return "openai-completions";
  }
  if (req.api === "anthropic-messages" || (provider === "anthropic" && !req.api)) {
    return "anthropic-messages";
  }
  if (req.api === "google-generative-ai") {
    return "google-generative-ai";
  }
  if (req.api === "openai-responses" || req.api === "openai-codex-responses") {
    return "openai-responses";
  }
  if (provider === "openai-codex" && req.kind !== "image-generation") {
    return "openai-responses";
  }
  if (req.api === "openai-completions" || !req.api) {
    return "openai-completions";
  }
  return null;
}

function buildWireAuthHeaders(api: ModelApi, token: string): Record<string, string> {
  if (api === "anthropic-messages") {
    return { "x-api-key": token };
  }
  if (api === "google-generative-ai") {
    return { "x-goog-api-key": token };
  }
  return { Authorization: `Bearer ${token}` };
}

function extractResponseTrace(headers: ResponseHeaderInput): ResponseTraceMeta | undefined {
  const raw = readHeaderCaseInsensitive(headers, "x-cpa-trace-id");
  if (!raw) {
    return undefined;
  }
  const parsed = parseCliProxyTraceId(raw);
  if (!parsed) {
    return undefined;
  }
  return {
    traceId: raw,
    authIndex: parsed.authIndex,
    requestId: parsed.requestId,
  };
}

function rewriteGeminiModelPath(urlStr: string, wireModelId: string): string {
  try {
    const parsed = new URL(urlStr);
    const updated = parsed.pathname.replace(
      /(\/models\/)([^/:]+)(:[^/]+)?$/u,
      (_, lead: string, _id: string, op?: string) => {
        return `${lead}${encodeURIComponent(wireModelId)}${op ?? ""}`;
      },
    );
    if (updated === parsed.pathname) {
      return urlStr;
    }
    parsed.pathname = updated;
    return parsed.href;
  } catch {
    return urlStr;
  }
}

function rewriteJsonBodyModel(body: unknown, wireModelId: string): string | undefined {
  if (typeof body !== "string" || !body.trim().startsWith("{")) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.model !== "string" || obj.model === wireModelId) {
      return undefined;
    }
    return JSON.stringify({ ...obj, model: wireModelId });
  } catch {
    return undefined;
  }
}

function createRewritingFetch(params: {
  baseFetch: typeof fetch;
  api: ModelApi;
  wireModelId: string;
  onTrace?: (meta: ResponseTraceMeta) => void;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    let nextInput = input;
    let nextInit = init;
    if (params.api === "google-generative-ai") {
      if (typeof input === "string") {
        nextInput = rewriteGeminiModelPath(input, params.wireModelId);
      } else if (input instanceof URL) {
        nextInput = new URL(rewriteGeminiModelPath(input.href, params.wireModelId));
      }
    }
    if (init?.body !== undefined) {
      const rewritten = rewriteJsonBodyModel(init.body, params.wireModelId);
      if (rewritten !== undefined) {
        nextInit = { ...init, body: rewritten };
      }
    }
    const res = await params.baseFetch(nextInput, nextInit);
    const trace = extractResponseTrace(res.headers);
    if (trace) {
      params.onTrace?.({ ...trace, status: res.status });
    }
    return res;
  }) as typeof fetch;
}

/**
 * Create the 5-method CLIProxyAPI `VirtualAccountAdapter`, reusing `management-api.ts`,
 * `management-read.ts`, `management-write.ts`, `vendor-usage.ts`, and `guardRouterManagementFetch`.
 */
export function createCliProxyVirtualAccountAdapter(): VirtualAccountAdapter {
  return {
    id: CLIPROXY_PROVIDER_ID,

    async listAccounts(conn: AdapterConnectionContext): Promise<VirtualAccountSnapshot[]> {
      const managementAuth = conn.managementToken?.trim(); // secret-scan-ok: runtime value from connection context
      const routerRoot = resolveManagementRoot(conn);
      if (!managementAuth || !routerRoot) {
        return [];
      }
      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      const read = await readCliProxyManagement({
        provider: conn.providerId,
        token: managementAuth,
        routerRoot,
        timeoutMs: conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS,
        fetchFn,
      });
      const managementHold = heldUntil();
      if (managementHold !== undefined) {
        recordCliProxyManagementHold(conn.connectionProfileId, managementHold, conn.now?.() ?? Date.now());
      }
      if (!read.ok) {
        throw new Error(read.error);
      }
      return normalizeCliProxyCredentialsToSnapshots({
        credentials: read.credentials,
        modelsByRef: read.modelsByRef,
        modelDefinitions: read.modelDefinitions,
        observedAt: conn.now?.() ?? Date.now(),
        label: CLIPROXY_ADAPTER_LABEL,
        operatorScoped: conn.operatorScoped !== false,
        knownPrefixesByRef: conn.knownPrefixesByRef,
      });
    },

    async nameAccounts(conn: AdapterConnectionContext, refs: string[]): Promise<NameAccountsResult> {
      const managementAuth = conn.managementToken?.trim(); // secret-scan-ok: runtime value from connection context
      const routerRoot = resolveManagementRoot(conn);
      if (!managementAuth || !routerRoot) {
        return { ok: false, error: "Router management credentials are not linked", results: [] };
      }
      const assignments = allocateCliProxyOpaquePrefixes(refs, {
        existingPrefixes: conn.existingPrefixes,
        preferredPrefixes: conn.preferredPrefixes,
      });
      if (assignments.length === 0) {
        return { ok: true, results: [] };
      }
      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      const written = await assignCliProxyAccountPrefixes({
        provider: conn.providerId,
        token: managementAuth,
        routerRoot,
        timeoutMs: conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS,
        fetchFn,
        assignments,
      });
      const managementHold = heldUntil();
      if (managementHold !== undefined) {
        recordCliProxyManagementHold(conn.connectionProfileId, managementHold, conn.now?.() ?? Date.now());
      }
      const mapped = written.results.map((entry) => ({
        ref: entry.ref,
        prefix: entry.prefix,
        outcome: entry.outcome === "cleared" ? ("skipped" as const) : entry.outcome,
        ...(entry.status !== undefined ? { status: entry.status } : {}),
        ...(entry.reason ? { reason: entry.reason } : {}),
      }));
      return written.ok ? { ok: true, results: mapped } : { ok: false, error: written.error, results: mapped };
    },

    prepareRequest(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia,
      req: OutboundProviderRequest,
    ): PreparedProviderRequest | null {
      const clientAuth = conn.clientToken?.trim(); // secret-scan-ok: runtime value from connection context
      const prefix = account.prefix.trim();
      if (!clientAuth || !prefix) {
        return null;
      }
      const api = pickOutboundWireApi(req);
      if (!api) {
        return null;
      }
      const wireBaseUrls = buildCliProxyWireBaseUrls(conn.baseUrl);
      const baseUrl = wireBaseUrls[api];
      if (!baseUrl) {
        return null;
      }
      const rawWireId = req.wireModelIds?.[req.modelId]?.trim() || req.modelId.trim();
      if (!rawWireId) {
        return null;
      }
      // path-comparison-allow: a model id's router prefix (`a1/claude-…`), not a filesystem path; nothing is resolved
      const wireModelId = rawWireId.startsWith(`${prefix}/`) ? rawWireId : `${prefix}/${rawWireId}`;
      const headers = buildWireAuthHeaders(api, clientAuth);
      const wrappedFetch = createRewritingFetch({
        baseFetch: conn.fetchFn ?? fetch,
        api,
        wireModelId,
      });
      return {
        baseUrl,
        api,
        token: clientAuth, // secret-scan-ok: resolved runtime credential value
        wireModelId,
        headers,
        fetch: wrappedFetch,
        onResponseTrace: extractResponseTrace,
      };
    },

    async fetchAccountUsage(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia,
    ): Promise<ProviderUsageSnapshot> {
      return await enqueueConnectionUsage(conn.connectionProfileId, async () => {
        const vendorType = resolveCliProxyVendorUsageType(conn.accountTypeHint, conn.upstreamProvider);
        const provider = conn.upstreamProvider?.trim() || CLIPROXY_PROVIDER_ID;
        if (!vendorType) {
          return {
            provider,
            displayName: account.label || CLIPROXY_ADAPTER_LABEL,
            windows: [],
            routerAccountStatus: "active",
          };
        }
        const managementAuth = conn.managementToken?.trim() ?? ""; // secret-scan-ok: runtime value from connection context
        const routerRoot = resolveManagementRoot(conn);
        const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
        const snapshot = await fetchCliProxyAccountUsageSnapshot({
          provider: conn.providerId,
          token: managementAuth,
          routerRoot,
          routerAccount: {
            ref: account.ref,
            type: vendorType,
            prefix: account.prefix,
            ...(conn.planHint ? { plan: conn.planHint } : {}),
          },
          routerManagementHeldUntil: heldUntil,
          timeoutMs: conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS,
          fetchFn,
          ...(conn.now ? { now: conn.now } : {}),
        });
        const managementHold = heldUntil();
        if (managementHold !== undefined) {
          recordCliProxyManagementHold(conn.connectionProfileId, managementHold, conn.now?.() ?? Date.now());
        }
        return {
          ...snapshot,
          provider,
        };
      });
    },

    classifyError(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia | null,
      err: ProviderWireError,
    ): ClassifiedProviderError {
      return classifyCliProxyWireError(conn, account, err);
    },

    connectionHealth(connectionProfileId: string, now?: number): AdapterConnectionHealth {
      return getCliProxyConnectionHealth(connectionProfileId, now);
    },

    async onDisconnect(conn: AdapterConnectionContext): Promise<void> {
      clearCliProxyConnectionHealth(conn.connectionProfileId);
      usageQueueByConnection.delete(conn.connectionProfileId.trim().toLowerCase());
    },
  };
}
