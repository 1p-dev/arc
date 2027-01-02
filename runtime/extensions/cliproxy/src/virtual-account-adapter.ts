import type { ModelApi } from "player-one/plugin-sdk/provider-models";
import type { ProviderLimitResetCall, ProviderUsageSnapshot } from "player-one/plugin-sdk/provider-usage";
import { dropRouterPrefixedCopies } from "player-one/plugin-sdk/router-model-map";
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
  type VirtualAccountClearCooldownOptions,
  type VirtualAccountClearCooldownResult,
  type VirtualAccountRouterPauseResult,
  type VirtualAccountSnapshot,
  type VirtualAccountVia,
} from "player-one/plugin-sdk/virtual-account-adapter";
import { relayLimitResetCall } from "./limit-reset-relay.js";
import { isLocalCliProxyRoot, requestCliProxyManagement, resolveCliProxyManagementRoot } from "./management-api.js";
import { readCliProxyManagement } from "./management-read.js";
import { assignCliProxyAccountPrefixes } from "./management-write.js";
import { fetchCliProxyAccountUsageSnapshot, fetchCliProxyRouterObservedAccountUsageSnapshot } from "./vendor-usage.js";
import {
  classifyCliProxyWireError,
  clearCliProxyConnectionHealth,
  getCliProxyConnectionHealth,
  getCliProxyManagementHold,
  readHeaderCaseInsensitive,
  recordCliProxyManagementHold,
} from "./virtual-account-errors.js";
import {
  allocateCliProxyOpaquePrefixes,
  cliProxyAccountListing,
  normalizeCliProxyCredentialsToSnapshots,
  resolveCliProxyVendorUsageType,
} from "./virtual-account-mapping.js";
import { buildCliProxyWireBaseUrls, CLIPROXY_PROVIDER_ID, normalizeCliProxyRootUrl } from "./wires.js";

export const CLIPROXY_ADAPTER_LABEL = "CLIProxyAPI";
const DEFAULT_MANAGEMENT_TIMEOUT_MS = 15_000;

const CODEX_BRANDED_PLANS: Readonly<Record<string, string>> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

const ANTIGRAVITY_BRANDED_PLANS: Readonly<Record<string, string>> = {
  free: "Free",
  pro: "Pro",
  ultra: "Ultra",
  "ultra-lite": "Ultra Lite",
};

const GENERIC_UPSTREAM_PLAN_LABELS = new Set([
  "claude",
  "anthropic",
  "chatgpt",
  "openai",
  "openai-codex",
  "codex",
  "antigravity",
  "google-antigravity",
]);

function formatObservedAdapterPlan(provider: string, rawPlan: string | undefined): string | undefined {
  const trimmed = typeof rawPlan === "string" ? rawPlan.trim() : "";
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (GENERIC_UPSTREAM_PLAN_LABELS.has(lower)) {
    return undefined;
  }
  const normalized = provider.trim().toLowerCase();
  if (normalized === "openai-codex" || normalized === "codex") {
    if (lower.startsWith("chatgpt ")) {
      return trimmed;
    }
    const match = /^([a-z][a-z0-9_-]{0,23})(\s+\(\$[0-9.,]+\))?$/iu.exec(trimmed);
    if (match) {
      const known = CODEX_BRANDED_PLANS[match[1].toLowerCase()];
      if (known) {
        return `ChatGPT ${known}${match[2] ?? ""}`;
      }
    }
    return trimmed;
  }
  if (normalized === "google-antigravity" || normalized === "antigravity") {
    return ANTIGRAVITY_BRANDED_PLANS[lower] ?? trimmed;
  }
  return trimmed;
}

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

function parseCliProxyRetryMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function collectAuthFileRetryAt(entry: Record<string, unknown>, now: number): number | undefined {
  let latest: number | undefined;
  const consider = (raw: unknown) => {
    const ts = parseCliProxyRetryMs(raw);
    if (ts !== undefined && ts > now && (latest === undefined || ts > latest)) {
      latest = ts;
    }
  };
  consider(entry.next_retry_after);
  const cooldowns = entry.cooldowns;
  if (Array.isArray(cooldowns)) {
    for (const item of cooldowns) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        consider(rec.next_retry_after);
        consider(rec.retry_after);
        consider(rec.until);
      }
    }
  } else if (cooldowns && typeof cooldowns === "object") {
    for (const value of Object.values(cooldowns as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        const rec = value as Record<string, unknown>;
        consider(rec.next_retry_after);
        consider(rec.retry_after);
        consider(rec.until);
      } else {
        consider(value);
      }
    }
  }
  return latest;
}

function formatCliProxyStillHoldingNote(retryAt: number | undefined, detail?: string): string {
  const suffix = detail ? ` (${detail})` : "";
  if (retryAt !== undefined) {
    return `CLIProxyAPI is still holding this account in cooldown until ${new Date(retryAt).toISOString()}${suffix}.`;
  }
  return `CLIProxyAPI is still holding this account in cooldown${suffix}.`;
}

function extractAuthFilesList(payload: unknown): Array<Record<string, unknown>> {
  const raw = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { files?: unknown }).files)
      ? (payload as { files: unknown[] }).files
      : [];
  return raw.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object");
}

function findMatchingAuthFile(files: Array<Record<string, unknown>>, ref: string): Record<string, unknown> | undefined {
  const target = ref.trim();
  if (!target) {
    return undefined;
  }
  return files.find((entry) => {
    const authIndex = typeof entry.auth_index === "string" ? entry.auth_index.trim() : "";
    if (authIndex === target) {
      return true;
    }
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    return id === target;
  });
}

/**
 * Create the CLIProxyAPI `VirtualAccountAdapter`, reusing `management-api.ts`,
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
      recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), conn.now?.() ?? Date.now());
      if (!read.ok) {
        // The reason rides on the error so the sync can record it for the router card (T-1209).
        throw Object.assign(new Error(read.error), read.failure ? { failure: read.failure } : {});
      }
      conn.onListing?.(cliProxyAccountListing(read.credentials));
      return normalizeCliProxyCredentialsToSnapshots({
        credentials: read.credentials,
        modelsByRef: read.modelsByRef,
        modelDefinitions: read.modelDefinitions,
        unreadableModelRefs: read.unreadableModelRefs,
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
      recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), conn.now?.() ?? Date.now());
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
        const provider = conn.upstreamProvider?.trim() || CLIPROXY_PROVIDER_ID;
        const viaLabel = account.label || CLIPROXY_ADAPTER_LABEL;
        const managementAuth = conn.managementToken?.trim() ?? ""; // secret-scan-ok: runtime value from connection context
        const routerRoot = resolveManagementRoot(conn);
        const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);

        // API-key virtual accounts must never hit vendor OAuth quota endpoints (`/v8/management/requests/api-call`);
        // return router-observed status and signals through the standard per-profile snapshot instead.
        const vendorType =
          conn.accountKind === "api"
            ? undefined
            : resolveCliProxyVendorUsageType(conn.accountTypeHint, conn.upstreamProvider);
        if (!vendorType) {
          const fallback = await fetchCliProxyRouterObservedAccountUsageSnapshot({
            ref: account.ref,
            ...(conn.planHint ? { plan: conn.planHint } : {}),
            token: managementAuth,
            routerRoot,
            routerManagementHeldUntil: heldUntil,
            timeoutMs: conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS,
            fetchFn,
            ...(conn.now ? { now: conn.now } : {}),
          });
          recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), conn.now?.() ?? Date.now());
          const formattedPlan = formatObservedAdapterPlan(provider, fallback.plan ?? conn.planHint);
          const { plan: _rawPlan, ...fallbackRest } = fallback;
          return {
            ...fallbackRest,
            provider,
            viaLabel,
            ...(formattedPlan ? { plan: formattedPlan } : {}),
          };
        }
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
          ...(conn.forcePlanRefresh ? { forcePlanRefresh: true } : {}),
        });
        recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), conn.now?.() ?? Date.now());
        const formattedPlan = formatObservedAdapterPlan(provider, snapshot.plan ?? conn.planHint);
        const { plan: _rawPlan, ...snapshotRest } = snapshot;
        return {
          ...snapshotRest,
          provider,
          viaLabel,
          ...(formattedPlan ? { plan: formattedPlan } : {}),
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

    managementHold(connectionProfileId: string, now?: number): { until: number } | undefined {
      return getCliProxyManagementHold(connectionProfileId, now);
    },

    async onDisconnect(conn: AdapterConnectionContext): Promise<void> {
      clearCliProxyConnectionHealth(conn.connectionProfileId);
      usageQueueByConnection.delete(conn.connectionProfileId.trim().toLowerCase());
    },

    async holdsCooldown(conn: AdapterConnectionContext, account: VirtualAccountVia): Promise<boolean | undefined> {
      const now = conn.now?.() ?? Date.now();
      const managementAuth = conn.managementToken?.trim(); // secret-scan-ok: runtime value from connection context
      const root = resolveCliProxyManagementRoot(resolveManagementRoot(conn));
      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      const recordHold = () => recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), now);
      if (!managementAuth || !root || heldUntil() !== undefined) {
        return undefined;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS);
      try {
        const listRes = await requestCliProxyManagement({
          root,
          route: "authFiles",
          managementKey: managementAuth,
          fetchFn,
          signal: controller.signal,
        });
        recordHold();
        if (!listRes.ok) {
          return undefined;
        }
        const entry = findMatchingAuthFile(extractAuthFilesList(await listRes.json().catch(() => null)), account.ref);
        // An account that is missing or switched off there is for the clear itself to explain.
        if (!entry || entry.disabled === true) {
          return undefined;
        }
        return entry.unavailable === true || collectAuthFileRetryAt(entry, now) !== undefined;
      } catch {
        recordHold();
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    },

    async clearCooldown(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia,
      options?: VirtualAccountClearCooldownOptions,
    ): Promise<VirtualAccountClearCooldownResult> {
      const now = conn.now?.() ?? Date.now();
      const timeoutMs = conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS;
      const managementAuth = conn.managementToken?.trim(); // secret-scan-ok: runtime value from connection context
      const routerRoot = resolveManagementRoot(conn);
      const root = resolveCliProxyManagementRoot(routerRoot);
      if (!managementAuth || !root) {
        return {
          cleared: false,
          routerStillHolding: true,
          note: "CLIProxyAPI management key is not linked; Arc cleared its own cooldowns, but the router's state could not be checked.",
        };
      }

      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      const recordHold = () => recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), now);

      if (heldUntil() !== undefined) {
        recordHold();
        return {
          cleared: false,
          routerStillHolding: true,
          note: "CLIProxyAPI management access is paused after an auth error; relink the management key to check or clear router holds.",
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const listRes = await requestCliProxyManagement({
          root,
          route: "authFiles",
          managementKey: managementAuth,
          fetchFn,
          signal: controller.signal,
        });
        recordHold();
        if (!listRes.ok) {
          return {
            cleared: false,
            routerStillHolding: true,
            note: `CLIProxyAPI did not expose /v0/management/auth-files (HTTP ${listRes.status}); the router may still hold this account in cooldown.`,
          };
        }
        const payload = (await listRes.json().catch(() => null)) as unknown;
        const entry = findMatchingAuthFile(extractAuthFilesList(payload), account.ref);
        if (!entry) {
          return {
            cleared: false,
            routerStillHolding: false,
            note: "Account was not found in CLIProxyAPI auth files.",
          };
        }

        const retryAt = collectAuthFileRetryAt(entry, now);
        if (entry.disabled === true) {
          return {
            cleared: false,
            routerStillHolding: true,
            ...(retryAt !== undefined ? { retryAt } : {}),
            note: "This account is disabled in CLIProxyAPI. Re-enable it in the router's management panel.",
          };
        }

        const hasActiveCooldown = entry.unavailable === true || retryAt !== undefined;
        if (!hasActiveCooldown) {
          return { cleared: true, routerStillHolding: false };
        }

        const fileName = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!fileName) {
          return {
            cleared: false,
            routerStillHolding: true,
            ...(retryAt !== undefined ? { retryAt } : {}),
            note: formatCliProxyStillHoldingNote(retryAt, "missing auth file name"),
          };
        }

        if (!isLocalCliProxyRoot(root) && options?.confirmSharedRouter !== true) {
          return {
            cleared: false,
            routerStillHolding: true,
            requiresConfirm: true,
            ...(retryAt !== undefined ? { retryAt } : {}),
            note: "Clearing cooldown on a remote/shared CLIProxyAPI router briefly disables and re-enables this account for all router users. Confirm to proceed.",
          };
        }

        let disabledSucceeded = false;
        let reenableOk = false;
        let reenableError: string | undefined;
        try {
          const disableRes = await requestCliProxyManagement({
            root,
            route: "authFileStatus",
            managementKey: managementAuth,
            fetchFn,
            signal: controller.signal,
            body: { name: fileName, disabled: true },
          });
          recordHold();
          if (!disableRes.ok) {
            return {
              cleared: false,
              routerStillHolding: true,
              ...(retryAt !== undefined ? { retryAt } : {}),
              note: formatCliProxyStillHoldingNote(retryAt, `HTTP ${disableRes.status}`),
            };
          }
          disabledSucceeded = true;
        } finally {
          if (disabledSucceeded) {
            const restoreController = new AbortController();
            const restoreTimer = setTimeout(() => restoreController.abort(), timeoutMs);
            try {
              const enableRes = await requestCliProxyManagement({
                root,
                route: "authFileStatus",
                managementKey: managementAuth,
                fetchFn,
                signal: restoreController.signal,
                body: { name: fileName, disabled: false },
              });
              recordHold();
              reenableOk = enableRes.ok;
              if (!enableRes.ok) {
                reenableError = `HTTP ${enableRes.status}`;
              }
            } catch (err) {
              recordHold();
              reenableError = err instanceof Error ? err.message : String(err);
            } finally {
              clearTimeout(restoreTimer);
            }
          }
        }

        if (!reenableOk) {
          return {
            cleared: false,
            routerStillHolding: true,
            ...(retryAt !== undefined ? { retryAt } : {}),
            note: `CLIProxyAPI accepted disable=true for ${fileName} but re-enabling failed (${reenableError ?? "unknown error"}). Re-enable it in the router's management panel.`,
          };
        }
        return { cleared: true, routerStillHolding: false };
      } catch (err) {
        recordHold();
        const detail = err instanceof Error ? err.message : String(err);
        return {
          cleared: false,
          routerStillHolding: true,
          note: formatCliProxyStillHoldingNote(undefined, detail),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    async sendLimitResetCall(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia,
      call: ProviderLimitResetCall,
      ids: Readonly<Record<string, string>>,
    ) {
      const vendor =
        conn.accountKind === "api"
          ? undefined
          : resolveCliProxyVendorUsageType(conn.accountTypeHint, conn.upstreamProvider);
      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      if ((vendor !== "claude" && vendor !== "codex") || heldUntil() !== undefined) {
        return "not_sent";
      }
      try {
        return await relayLimitResetCall({
          routerRoot: resolveManagementRoot(conn),
          managementAuth: conn.managementToken?.trim() ?? "", // secret-scan-ok: runtime value from connection context
          vendor,
          provider: conn.upstreamProvider ?? "",
          ref: account.ref,
          call,
          ids,
          timeoutMs: conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS,
          fetchFn,
        });
      } finally {
        recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), conn.now?.() ?? Date.now());
      }
    },

    async setPausedInRouter(
      conn: AdapterConnectionContext,
      account: VirtualAccountVia,
      paused: boolean,
    ): Promise<VirtualAccountRouterPauseResult> {
      const now = conn.now?.() ?? Date.now();
      const managementAuth = conn.managementToken?.trim(); // secret-scan-ok: runtime value from connection context
      const root = resolveCliProxyManagementRoot(resolveManagementRoot(conn));
      if (!managementAuth || !root) {
        return {
          ok: false,
          note: "CLIProxyAPI management key is not linked, so Arc cannot change this account there.",
        };
      }
      const { fetchFn, heldUntil } = resolveGuardedManagementFetch(conn);
      const recordHold = () => recordCliProxyManagementHold(conn.connectionProfileId, heldUntil(), now);
      if (heldUntil() !== undefined) {
        recordHold();
        return {
          ok: false,
          note: "CLIProxyAPI management access is paused after an auth error; relink the management key first.",
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), conn.timeoutMs ?? DEFAULT_MANAGEMENT_TIMEOUT_MS);
      try {
        const listRes = await requestCliProxyManagement({
          root,
          route: "authFiles",
          managementKey: managementAuth,
          fetchFn,
          signal: controller.signal,
        });
        recordHold();
        if (!listRes.ok) {
          return { ok: false, note: `CLIProxyAPI did not list its accounts (HTTP ${listRes.status}).` };
        }
        const entry = findMatchingAuthFile(extractAuthFilesList(await listRes.json().catch(() => null)), account.ref);
        if (!entry) {
          return { ok: false, note: "This account was not found in CLIProxyAPI." };
        }
        // The router's own word is what the account window shows, so an account already as asked is left untouched.
        if ((entry.disabled === true) === paused) {
          return { ok: true, pausedInRouter: paused };
        }
        const fileName = typeof entry.name === "string" ? entry.name.trim() : "";
        if (!fileName) {
          return {
            ok: false,
            pausedInRouter: entry.disabled === true,
            note: "CLIProxyAPI gave this account no file name.",
          };
        }
        const res = await requestCliProxyManagement({
          root,
          route: "authFileStatus",
          managementKey: managementAuth,
          fetchFn,
          signal: controller.signal,
          body: { name: fileName, disabled: paused },
        });
        recordHold();
        if (!res.ok) {
          return {
            ok: false,
            pausedInRouter: entry.disabled === true,
            note: `CLIProxyAPI refused the change (HTTP ${res.status}).`,
          };
        }
        return { ok: true, pausedInRouter: paused };
      } catch {
        recordHold();
        return {
          ok: false,
          note: "CLIProxyAPI could not be reached.",
        };
      } finally {
        clearTimeout(timer);
      }
    },

    filterDiscoveredModels<T extends { id: string }>(rows: readonly T[]): T[] {
      return dropRouterPrefixedCopies(rows);
    },
  };
}
