import type { AccountKind } from "../../canon/account-kind.js";
import type { RoutableKind } from "../../canon/account-routability.js";
import type { EffortLevel } from "../../catalog/catalogue-format.js";
import type { ModelApi } from "../../config/types.models.js";
import type { LimitResetSent } from "../../infra/provider-usage.limit-reset-reads.js";
import type { ProviderLimitResetCall } from "../../infra/provider-usage.limit-reset-support.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";

/**
 * Generic transport binding carried on a virtual account stored in `auth-profiles.json`.
 * Absent on direct accounts.
 */
export type VirtualAccountVia = {
  /** Adapter plugin id (e.g. `"cliproxy"`). */
  adapter: string;
  /** Profile id of the parent router connection (e.g. `"cliproxy:default"`). */
  connectionProfileId: string;
  /** Adapter-assigned routing prefix (e.g. `"a1"`). */
  prefix: string;
  /** Stable adapter-side handle (e.g. CLIProxyAPI `auth_index`), survives 0-model syncs. */
  ref: string;
  /** Human label for UI chips/windows (e.g. `"CLIProxyAPI"`). */
  label: string;
};

export const VIRTUAL_ACCOUNT_DISPLAY_STATUSES = [
  "active",
  "disabled_upstream",
  "sign_in_failed",
  "not_serving",
] as const;

export type VirtualAccountDisplayStatus = (typeof VIRTUAL_ACCOUNT_DISPLAY_STATUSES)[number];

/** Standard non-secret display profile for a virtual account (redacted at non-operator read boundaries). */
export type VirtualAccountDisplay = {
  email?: string;
  plan?: string;
  orgName?: string;
  accountId?: string;
  status?: VirtualAccountDisplayStatus;
  /** The upstream vendor suspended this account (the router reports why it switched it off). Rides with
   * `status: "disabled_upstream"`, so routing reads stay as they are; surfaces say "suspended by the provider"
   * and offer the appeal link instead of a reconnect. Absent once the router reports the account active again. */
  suspension?: { appealUrl?: string };
};

/** Optional virtual-account fields carried on `ApiKeyCredential` (absent on direct accounts). */
export type VirtualAccountFields = {
  /** True canon account kind: `"subscription" | "api" | "included"` (NEVER `"api_key"`). */
  accountKind: AccountKind;
  /** Canonical model IDs currently served by this account (empty when 0-model / not serving). */
  servedModels: string[];
  /** Routing kinds this account can actually serve over its adapter wire. */
  servedKinds: RoutableKind[];
  /** Optional map when adapter wire ID differs from canonical ID (e.g. Antigravity suffixes). */
  wireModelIds?: Record<string, string>;
  /** Standard non-secret display profile (redacted at non-operator read boundaries). */
  display?: VirtualAccountDisplay;
  /** Generic transport binding. */
  via: VirtualAccountVia;
};

/** Effort capability definition reported by an adapter for a served model (e.g. Antigravity definitions). */
export type VirtualAccountModelEffort = {
  levels: EffortLevel[];
  zeroAllowed: boolean;
};

/** One account reported by `VirtualAccountAdapter.listAccounts`, normalized to its real upstream provider. */
export type VirtualAccountSnapshot = {
  /** Canonical upstream Arc provider id (e.g. `"anthropic"`, `"openai-codex"`, `"google-antigravity"`). */
  provider: string;
  /** True canon account kind (`"subscription" | "api" | "included"`, NEVER `"api_key"`). */
  accountKind: AccountKind;
  /** Stable adapter-side handle (e.g. CLIProxyAPI `auth_index`). */
  ref: string;
  /** Adapter-assigned routing prefix (e.g. `"a1"`), omitted until named. */
  prefix?: string;
  /** Canonical model IDs currently served by this account (without account prefix). */
  servedModels: string[];
  /** Routing kinds this account can actually serve over this adapter wire. */
  servedKinds: RoutableKind[];
  /** Optional map from canonical model ID to adapter wire model ID (without account prefix). */
  wireModelIds?: Record<string, string>;
  /** Optional effort definitions reported by the adapter for served models. */
  modelEfforts?: Record<string, VirtualAccountModelEffort>;
  /** Non-secret display profile (raw keys stripped; emails stripped at non-operator boundaries). */
  display?: VirtualAccountDisplay;
  /** Human label for the adapter connection (e.g. `"CLIProxyAPI"`). */
  label: string;
  /** Observation timestamp (epoch ms). */
  observedAt: number;
  /** Adapter-reported credential/quota cooldown horizon (epoch ms), when cooling or blocked. */
  nextRetryAt?: number;
  /** Adapter-reported per-model cooldown horizons observed during listing. */
  modelCooldowns?: Record<string, { until: number; reason: string }>;
  /** True when this account's model list failed to load on this read (keep the prior stored list). */
  modelListUnreadable?: boolean;
};

/** What one successful read of the router's account list held, usable by Arc or not. */
export type AdapterAccountListing = {
  /** The `ref` of every account the router listed, also of those `listAccounts` leaves out. */
  refs: readonly string[];
  /** False when the list was cut short or held an account without a `ref`: then a missing account proves nothing. */
  complete: boolean;
};

/** Connection context passed by core into `VirtualAccountAdapter` methods. */
export type AdapterConnectionContext = {
  /** Profile id of the parent connection (e.g. `"cliproxy:default"`). */
  connectionProfileId: string;
  /** Connection provider id (e.g. `"cliproxy"`). */
  providerId: string;
  /** Normalized inference base URL of the connection (e.g. `"http://127.0.0.1:8317/v1"`). */
  baseUrl: string;
  /** Management API root URL when linked (e.g. `"http://127.0.0.1:8317"`). */
  managementRoot?: string;
  /** Resolved inference client bearer/key credential for the connection. */
  clientToken?: string; // secret-scan-ok: type-only field
  /** Resolved management API credential for listing/naming/usage reads. */
  managementToken?: string; // secret-scan-ok: type-only field
  /** Guarded management fetch (wrapped with `guardRouterManagementFetch`). */
  managementFetch?: typeof fetch;
  /** Returns epoch ms until which the management key is held after a 401/403 refusal. */
  managementHeldUntil?: () => number | undefined;
  /** Optional custom fetch implementation (for tests or custom transport). */
  fetchFn?: typeof fetch;
  /** Per-operation timeout in ms. */
  timeoutMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Whether the read runs at an operator-scoped boundary (false strips PII such as email/orgName). */
  operatorScoped?: boolean;
  /**
   * Called by `listAccounts` after a successful read. Arc reads an account as deleted in its router only from what is
   * reported here, so an adapter that doesn't call it never has an account counted as deleted.
   */
  onListing?: (listing: AdapterAccountListing) => void;
  /** Previously stored prefixes keyed by `via.ref`, so 0-model syncs preserve prefixes. */
  knownPrefixesByRef?: Readonly<Record<string, string>>;
  /** Optional caller-chosen prefixes keyed by `via.ref` for `nameAccounts`. */
  preferredPrefixes?: Readonly<Record<string, string>>;
  /** Prefixes already assigned on this connection so `nameAccounts` allocates fresh ones. */
  existingPrefixes?: ReadonlySet<string>;
  /** Optional upstream credential type hint (e.g. `"claude"`, `"codex"`, `"antigravity"`) for usage reads. */
  accountTypeHint?: string;
  /** Optional canonical upstream provider id of the virtual account (for usage reads). */
  upstreamProvider?: string;
  /** True canon account kind of the virtual account (`"subscription" | "api" | "included"`). */
  accountKind?: AccountKind;
  /** Optional plan hint for usage reads. */
  planHint?: string;
  /** Bypass short-lived in-memory plan caches during this usage read (manual refresh or daily backstop). */
  forcePlanRefresh?: boolean;
};

/** Outcome of naming one account inside `VirtualAccountAdapter.nameAccounts`. */
export type NameAccountsOutcome = {
  ref: string;
  prefix: string;
  outcome: "named" | "skipped" | "failed";
  status?: number;
  reason?: string;
};

/** Result of `VirtualAccountAdapter.nameAccounts`. */
export type NameAccountsResult =
  | { ok: true; results: NameAccountsOutcome[] }
  | { ok: false; error: string; results: NameAccountsOutcome[] };

/** Outbound provider request passed to `VirtualAccountAdapter.prepareRequest`. */
export type OutboundProviderRequest = {
  /** Canonical upstream provider id (e.g. `"anthropic"`, `"openai-codex"`, `"google-antigravity"`). */
  provider: string;
  /** Canonical model id requested by core (e.g. `"claude-sonnet-5-5"`, `"gpt-image-2"`). */
  modelId: string;
  /** Routing kind of the outbound call. */
  kind: RoutableKind;
  /** Preferred wire API when known. */
  api?: ModelApi;
  /** Optional canonical -> adapter wire model id map from the virtual account. */
  wireModelIds?: Readonly<Record<string, string>>;
  /** Optional prompt-cache / session affinity key. */
  affinityKey?: string;
};

/** Parsed trace metadata captured from router response headers (e.g. `X-CPA-TRACE-ID`). */
export type ResponseTraceMeta = {
  traceId?: string;
  authIndex?: string;
  requestId?: string;
  status?: number;
};

export type ResponseHeaderInput = Headers | Readonly<Record<string, string | string[] | undefined>>;

/** Rewritten outbound request returned by `VirtualAccountAdapter.prepareRequest`. */
export type PreparedProviderRequest = {
  /** Target router wire base URL (same origin as the connection). */
  baseUrl: string;
  /** Wire protocol selected for this request. */
  api: ModelApi;
  /** Resolved connection credential sent to the router. */
  token: string; // secret-scan-ok: type-only field
  /** Rewritten outbound model id (`${prefix}/${wireId}`). */
  wireModelId: string;
  /** Outbound headers required by the router wire. */
  headers: Record<string, string>;
  /** Optional adapter-wrapped fetch for HTTP tool adapters (rewrites model in body/URL + captures trace). */
  fetch?: typeof fetch;
  /** Extracts trace metadata from response headers. */
  onResponseTrace?: (headers: ResponseHeaderInput) => ResponseTraceMeta | undefined;
};

/** Wire-level error input passed to `VirtualAccountAdapter.classifyError`. */
export type ProviderWireError = {
  /** HTTP status code, or undefined for transport/network failures before a response. */
  status?: number;
  /** Upstream error code/type when parsed from response body. */
  code?: string;
  /** Response error message or excerpt (sanitized before retention). */
  message?: string;
  /** Response headers (`Retry-After`, `X-CPA-TRACE-ID`, etc.). */
  headers?: ResponseHeaderInput;
  /** Canonical model id that failed. */
  modelId?: string;
  /** Virtual account profile id that failed, when known. */
  profileId?: string;
  /** True when the account lists or recently served `modelId` (guards against false `model_not_found`). */
  modelServedByAccount?: boolean;
  /** True when the underlying fetch threw before receiving an HTTP response. */
  networkError?: boolean;
  /** Clock override (epoch ms) for deterministic tests. */
  now?: number;
};

/** Structured failure trace retained in gateway logs and turn error metadata (secrets/emails stripped). */
export type VirtualAccountFailureTrace = {
  traceId?: string;
  connectionProfileId: string;
  profileId?: string;
  viaRef?: string;
  modelId?: string;
  status?: number;
  upstreamError?: string;
  retryAfterSec?: number;
};

/** Provider-owned classification returned by `VirtualAccountAdapter.classifyError`. */
export type ClassifiedProviderError =
  | {
      kind: "account_model_cooldown";
      retryAt: number;
      reason: string;
      trace: VirtualAccountFailureTrace;
    }
  | {
      kind: "auth_expired";
      reason: string;
      trace: VirtualAccountFailureTrace;
    }
  | {
      /** The upstream vendor suspended this account (for example Google's 403 `TOS_VIOLATION`): the sign-in is
       * fine, the vendor refuses the service. Reconnecting cannot help; the account owner appeals with the vendor. */
      kind: "account_suspended";
      reason: string;
      /** The vendor's own appeal page, when it named one (https only, checked by the adapter). */
      appealUrl?: string;
      trace: VirtualAccountFailureTrace;
    }
  | {
      kind: "connection_unreachable";
      holdUntil: number;
      reason: string;
      trace: VirtualAccountFailureTrace;
    }
  | {
      kind: "model_not_found";
      reason: string;
      trace: VirtualAccountFailureTrace;
    }
  | {
      kind: "upstream_error";
      retryable: boolean;
      reason: string;
      /**
       * The router is resting this account after a provider overload, and answers for it itself until then: asking the
       * same account sooner only gets the same refusal, while another account may serve.
       */
      pausedUntil?: number;
      trace: VirtualAccountFailureTrace;
    };

/** Connection-level health returned by `VirtualAccountAdapter.connectionHealth`. */
export type AdapterConnectionHealth =
  | { healthy: true }
  | {
      healthy: false;
      /** Only the router being down or refusing the client key: a refused management key never blocks model traffic. */
      reason: "connection_unreachable";
      until: number;
      detail?: string;
      /**
       * The router answered, and refused Arc's own key to it (with its HTTP status when it gave one, 401): every account behind it fails
       * auth until the key is fixed, and waiting does not help. Absent for a router that could not be reached.
       * The outage message names it (`auth-profiles/unavailable-accounts.ts`, T-1206).
       */
      clientKeyRejected?: { status?: number };
    };

/** Outcome of `VirtualAccountAdapter.setPausedInRouter`. */
export type VirtualAccountRouterPauseResult = {
  /** True when the router now holds the account as asked (or already did). */
  ok: boolean;
  /** What the router reports for the account after the call; absent when it could not be read. */
  pausedInRouter?: boolean;
  /** Plain human note on why it did not happen. Never carries a key. */
  note?: string;
};

/** Options for explicit operator `VirtualAccountAdapter.clearCooldown`. */
export type VirtualAccountClearCooldownOptions = {
  /** Operator explicitly confirmed clearing cooldown on a shared or remote router. */
  confirmSharedRouter?: boolean;
};

/** Outcome of explicit operator `VirtualAccountAdapter.clearCooldown`. */
export type VirtualAccountClearCooldownResult = {
  /** True when the adapter confirmed the router-side cooldown was cleared (or none was held). */
  cleared: boolean;
  /** True when the router itself is still holding the account unavailable. */
  routerStillHolding?: boolean;
  /** Earliest epoch ms when the router reports it will retry the account. */
  retryAt?: number;
  /** Plain human note explaining a router-side hold or confirmation prompt. */
  note?: string;
  /** True when the router is shared/remote and requires an explicit operator confirmation before resetting. */
  requiresConfirm?: boolean;
};

/**
 * The 5-method contract implemented by router/virtual-account provider plugins (e.g. CLIProxyAPI).
 * Everything outside these methods uses ordinary Arc account paths.
 */
export interface VirtualAccountAdapter {
  readonly id: string;

  /** 1. List accounts behind this connection, normalized to real upstream VirtualAccountSnapshot records. */
  listAccounts(conn: AdapterConnectionContext): Promise<VirtualAccountSnapshot[]>;

  /** 2. Assign stable opaque prefixes (`a1`, `a2`, ...) to unnamed accounts under connect consent. */
  nameAccounts(conn: AdapterConnectionContext, refs: string[]): Promise<NameAccountsResult>;

  /** 3. Rewrite ONE outbound call onto the router wire, or return null if this adapter does not proxy that kind/wire. */
  prepareRequest(
    conn: AdapterConnectionContext,
    account: VirtualAccountVia,
    req: OutboundProviderRequest,
  ): PreparedProviderRequest | null;

  /** 4. Read usage for ONE synced account as an ordinary per-profile ProviderUsageSnapshot. */
  fetchAccountUsage(conn: AdapterConnectionContext, account: VirtualAccountVia): Promise<ProviderUsageSnapshot>;

  /** 5. Classify wire errors, report connection health (20 s router-down / ban hold), explicit clear cooldown, and clean up on disconnect. */
  classifyError(
    conn: AdapterConnectionContext,
    account: VirtualAccountVia | null,
    err: ProviderWireError,
  ): ClassifiedProviderError;
  connectionHealth(connectionProfileId: string, now?: number): AdapterConnectionHealth;
  /**
   * Until when the router's management key is held after a refusal, for display only (T-1209). Management reads stay
   * unsent while it lasts; chat and Test through the client key are never blocked by it.
   */
  managementHold?(connectionProfileId: string, now?: number): { until: number } | undefined;
  /**
   * Whether the router rests this account now. It only reads, so it needs nobody's yes. Undefined when the router
   * can't be asked or its answer doesn't settle it.
   */
  holdsCooldown?(conn: AdapterConnectionContext, account: VirtualAccountVia): Promise<boolean | undefined>;
  /**
   * Explicitly clear a router-side cooldown for one virtual account on direct operator action.
   * NEVER called in background sync, routing, or automatic loops.
   */
  clearCooldown?(
    conn: AdapterConnectionContext,
    account: VirtualAccountVia,
    options?: VirtualAccountClearCooldownOptions,
  ): Promise<VirtualAccountClearCooldownResult>;
  /**
   * Switch one account off (`paused: true`) or back on in the router itself, for every app that uses the router (Use in
   * Arc 03 row 15). Only on the operator's own action or an agent's confirmed card, and only while Arc does not use
   * the account; NEVER called in background sync, routing, upgrades or automatic loops.
   */
  setPausedInRouter?(
    conn: AdapterConnectionContext,
    account: VirtualAccountVia,
    paused: boolean,
  ): Promise<VirtualAccountRouterPauseResult>;
  /**
   * Send one request the account's provider plugin declared for its limit resets (`ProviderLimitResetSupport`), with
   * the account's own sign-in and `ids` in its marked places. One that uses a reset goes out only on the operator's yes.
   */
  sendLimitResetCall?(
    conn: AdapterConnectionContext,
    account: VirtualAccountVia,
    call: ProviderLimitResetCall,
    ids: Readonly<Record<string, string>>,
  ): Promise<LimitResetSent>;
  /** Optional filter to drop adapter-specific per-account prefixed copies from a raw `/models` listing. */
  filterDiscoveredModels?<T extends { id: string }>(rows: readonly T[]): T[];
  onDisconnect?(conn: AdapterConnectionContext): Promise<void>;
}

const ADAPTER_REGISTRY_KEY = Symbol.for("player-one.virtual-account-adapters");

function adapterRegistry(): Map<string, VirtualAccountAdapter> {
  return resolveGlobalMap<string, VirtualAccountAdapter>(ADAPTER_REGISTRY_KEY);
}

function normalizeAdapterId(id: string): string {
  return id.trim().toLowerCase();
}

/** Register a `VirtualAccountAdapter` by its id (idempotent replace on re-register). */
export function registerVirtualAccountAdapter(adapter: VirtualAccountAdapter): void {
  const key = normalizeAdapterId(adapter.id);
  if (!key) {
    throw new Error("VirtualAccountAdapter id must be a non-empty string");
  }
  adapterRegistry().set(key, adapter);
}

/** Unregister a `VirtualAccountAdapter` by id. Returns true when an entry was removed. */
export function unregisterVirtualAccountAdapter(id: string): boolean {
  const key = normalizeAdapterId(id);
  return key ? adapterRegistry().delete(key) : false;
}

/** Look up a registered `VirtualAccountAdapter` by id. */
export function getVirtualAccountAdapter(id: string): VirtualAccountAdapter | undefined {
  const key = normalizeAdapterId(id);
  return key ? adapterRegistry().get(key) : undefined;
}

/** List all currently registered `VirtualAccountAdapter` instances. */
export function listVirtualAccountAdapters(): VirtualAccountAdapter[] {
  return [...adapterRegistry().values()];
}

/** Test isolation only. */
export function clearVirtualAccountAdaptersForTests(): void {
  adapterRegistry().clear();
}

const ADAPTER_SNAPSHOTS_KEY = Symbol.for("player-one.virtual-account-snapshots");

function adapterSnapshotStore(): Map<string, readonly VirtualAccountSnapshot[]> {
  return resolveGlobalMap<string, readonly VirtualAccountSnapshot[]>(ADAPTER_SNAPSHOTS_KEY);
}

/** Record the latest listed `VirtualAccountSnapshot[]` for an adapter connection (empty/undefined clears). */
export function setAdapterSnapshots(
  providerId: string,
  snapshots: readonly VirtualAccountSnapshot[] | undefined,
): void {
  const key = normalizeAdapterId(providerId);
  if (!key) {
    return;
  }
  if (!snapshots || snapshots.length === 0) {
    adapterSnapshotStore().delete(key);
    return;
  }
  adapterSnapshotStore().set(key, [...snapshots]);
}

/** Read the latest listed `VirtualAccountSnapshot[]` for an adapter connection, if any. */
export function getAdapterSnapshots(providerId: string): readonly VirtualAccountSnapshot[] | undefined {
  const key = normalizeAdapterId(providerId);
  return key ? adapterSnapshotStore().get(key) : undefined;
}

/** Test isolation only. */
export function clearAdapterSnapshotsForTests(): void {
  adapterSnapshotStore().clear();
}

export type AdapterSyncRefusalReason = "hand-made-profile" | "no-connection-key" | "invalid-snapshot";

export type AdapterSyncRefusalRecord = {
  profileId: string;
  /** Stable adapter-side account handle (`auth_index`) when known. */
  ref?: string;
  reason: AdapterSyncRefusalReason;
};

const ADAPTER_SYNC_REFUSALS_KEY = Symbol.for("player-one.virtual-account-sync-refusals");

function adapterSyncRefusalStore(): Map<string, readonly AdapterSyncRefusalRecord[]> {
  return resolveGlobalMap<string, readonly AdapterSyncRefusalRecord[]>(ADAPTER_SYNC_REFUSALS_KEY);
}

/** Record the latest sync refusals for an adapter connection (empty/undefined clears). */
export function setAdapterSyncRefusals(
  providerId: string,
  refusals: readonly AdapterSyncRefusalRecord[] | undefined,
): void {
  const key = normalizeAdapterId(providerId);
  if (!key) {
    return;
  }
  if (!refusals || refusals.length === 0) {
    adapterSyncRefusalStore().delete(key);
    return;
  }
  adapterSyncRefusalStore().set(
    key,
    refusals.map((entry) => ({ ...entry })),
  );
}

/** Read the latest sync refusals recorded by `syncAdapterAccounts` for an adapter connection, if any. */
export function getAdapterSyncRefusals(providerId: string): readonly AdapterSyncRefusalRecord[] | undefined {
  const key = normalizeAdapterId(providerId);
  return key ? adapterSyncRefusalStore().get(key) : undefined;
}

/** Test isolation only. */
export function clearAdapterSyncRefusalsForTests(): void {
  adapterSyncRefusalStore().clear();
}

const ADAPTER_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;

/** True when `value` is a valid opaque routing prefix segment (e.g. `"a1"`, `"team-a"`). */
export function isValidAdapterPrefix(value: string): boolean {
  return ADAPTER_PREFIX_RE.test(value.trim());
}

const VIA_PROFILE_ID_RE = /^([^:]+):via:([^:]+):([^:]+)$/u;

/** Build the canonical profile id for a virtual account: `<upstreamProvider>:via:<adapter>:<prefix>`. */
export function virtualAccountProfileId(provider: string, adapter: string, prefix: string): string {
  return `${provider.trim().toLowerCase()}:via:${adapter.trim().toLowerCase()}:${prefix.trim()}`;
}

/** Parse `<upstreamProvider>:via:<adapter>:<prefix>`, or undefined for non-virtual profile ids. */
export function parseVirtualAccountProfileId(
  profileId: string,
): { provider: string; adapter: string; prefix: string } | undefined {
  const trimmed = profileId.trim();
  const match = VIA_PROFILE_ID_RE.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const provider = match[1].trim();
  const adapter = match[2].trim();
  const prefix = match[3].trim();
  if (!provider || !adapter || !prefix) {
    return undefined;
  }
  return { provider, adapter, prefix };
}

/** True when a profile id has the `<provider>:via:<adapter>:<prefix>` shape. */
export function isVirtualAccountProfileId(profileId: string): boolean {
  return parseVirtualAccountProfileId(profileId) !== undefined;
}

const MAX_VENDOR_APPEAL_URL_CHARS = 512;
/** Google's machine code for an account suspended under its terms: the ErrorInfo `reason` in a 403 body, and the
 * code CLIProxyAPI v8.1.14 keeps on the credential (`status_message`). A code, never the English sentence. */
const VENDOR_SUSPENSION_CODE_RE = /"reason"\s*:\s*"TOS_VIOLATION"|\btos_violation\b/iu;
const VENDOR_APPEAL_URL_RE = /"appeal_url"\s*:\s*"([^"\\]{1,512})"/u;

/**
 * The vendor's appeal page, or undefined when it is not a plain https URL.
 *
 * Arc shows this as a link, and it arrives inside a provider or router answer, so it is data: only `https:` URLs
 * with a host, no user or password, and at most 512 characters are kept.
 */
export function safeVendorAppealUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_VENDOR_APPEAL_URL_CHARS) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    return undefined;
  }
  return url.toString();
}

/**
 * A vendor suspension named in an error (its code or body), with the vendor's appeal page when it gave one.
 * Matches the machine code only, so a suspension worded in any language is still caught and no prose is read.
 */
export function parseVendorSuspension(
  text: string | undefined,
): { reason: "tos_violation"; appealUrl?: string } | undefined {
  if (!text || !VENDOR_SUSPENSION_CODE_RE.test(text)) {
    return undefined;
  }
  const appealUrl = safeVendorAppealUrl(VENDOR_APPEAL_URL_RE.exec(text)?.[1]);
  return { reason: "tos_violation", ...(appealUrl ? { appealUrl } : {}) };
}

/**
 * Strip operator PII (`email`, `orgName`, `accountId`) from a virtual account's display block at
 * non-operator read boundaries (`usage.status`, `models.list`, sandboxed tools).
 */
export function redactVirtualAccountDisplay(
  display: VirtualAccountDisplay | undefined,
  options?: { operatorScoped?: boolean },
): VirtualAccountDisplay | undefined {
  if (!display) {
    return undefined;
  }
  if (options?.operatorScoped === true) {
    return { ...display };
  }
  const redacted: VirtualAccountDisplay = {
    ...(display.plan ? { plan: display.plan } : {}),
    ...(display.status ? { status: display.status } : {}),
    // The vendor's public appeal page names no one: it stays, so a non-operator view still says why.
    ...(display.suspension ? { suspension: { ...display.suspension } } : {}),
  };
  return Object.keys(redacted).length > 0 ? redacted : undefined;
}

export type VirtualAccountAdapterLoader = (adapterId: string, config?: unknown) => void;

const ADAPTER_LOADER_KEY = Symbol.for("player-one.virtual-account-adapter.loader");

function adapterLoaderSlot(): { loader?: VirtualAccountAdapterLoader } {
  const g = globalThis as Record<symbol, { loader?: VirtualAccountAdapterLoader }>;
  if (!g[ADAPTER_LOADER_KEY]) {
    g[ADAPTER_LOADER_KEY] = {};
  }
  return g[ADAPTER_LOADER_KEY];
}

/** Wire an on-demand plugin loader that registers a router's `VirtualAccountAdapter` before startup warmup finishes. */
export function setVirtualAccountAdapterLoader(loader: VirtualAccountAdapterLoader | undefined): void {
  adapterLoaderSlot().loader = loader;
}

/**
 * Return the registered `VirtualAccountAdapter` for `adapterId`, attempting an on-demand load
 * once if not registered in memory yet (e.g. during early startup recovery or custom router row ids).
 */
export function ensureVirtualAccountAdapterLoaded(
  adapterId: string,
  config?: unknown,
): VirtualAccountAdapter | undefined {
  const existing = getVirtualAccountAdapter(adapterId);
  if (existing) {
    return existing;
  }
  try {
    adapterLoaderSlot().loader?.(adapterId, config);
  } catch {
    // Best-effort lazy load: callers treat an unregistered adapter with an installed manifest as unknown.
  }
  return getVirtualAccountAdapter(adapterId);
}
