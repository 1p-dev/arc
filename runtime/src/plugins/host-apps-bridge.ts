/**
 * Leaf-safe runtime bridge for the `player-one/plugin-sdk/host-apps` seam.
 *
 * Keeps `plugin-sdk/host-apps` at a minimal module graph (zero channel or
 * runtime fan-out) while giving trusted operator extensions access to the
 * single host-app supervisor (`host-app/supervisor.ts`), registry
 * (`site-mounts.json`), provider discovery cache, and operator bell notices.
 *
 * Keeping the subpath out of ordinary plugin Jiti aliases (`sdk-alias.ts`) is
 * defence in depth against accidental imports by regular plugins, not a hard
 * security boundary against in-process code.
 *
 * Core registers the real implementation in `installPlayerOneHttpRoutes()` on
 * boot; tests can install a fake bridge via `registerHostAppsBridge()`.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type HostAppUrlBindingSummary = {
  port: number;
  domain: string;
  bindingId?: string;
  kind: "allocated" | "custom";
};

export type HostAppSpecSummary = {
  argv: string[];
  cwd?: string;
  port?: number;
  autostart: boolean;
  urlBinding?: HostAppUrlBindingSummary;
};

export type HostAppStatus = "starting" | "running" | "crashed" | "failed" | "stopped";

export type HostAppStateSummary = {
  status: HostAppStatus;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastExitAtMs?: number;
  restartsInWindow?: number;
  windowStartedAtMs?: number;
  lastError?: string;
};

export type HostAppMountSummary = {
  id: string;
  name?: string;
  workspaceId: string;
  dirPath: string;
  permanent: boolean;
  app: HostAppSpecSummary;
  appState?: HostAppStateSummary;
};

export type HostAppRuntimeInfo = {
  running: boolean;
  awaitingRespawn: boolean;
  pid?: number;
};

export type HostAppLaunchOptions = {
  /**
   * When true, clears a stale capped-out `failed` state from a prior container
   * run before launching. Never overrides an intentional operator `stopped` state.
   */
  resetFailedOnBoot?: boolean;
};

export type HostAppLaunchResult = { pid?: number } | { error: string; restoreHold?: boolean };

export type HostAppReconcileOptions = {
  /** Host-app mount ids already handled by the caller and skipped by default reconcile. */
  skipIds?: Iterable<string>;
};

export type HostAppReconcileResult = {
  launched: number;
  total: number;
};

export type HostAppProviderSummary = {
  id: string;
  type: string;
  baseUrl?: string;
  enabled: boolean;
  discovery: boolean;
  discoveredModelCount: number;
};

export type HostAppRefreshDiscoveryOptions = {
  /**
   * When set, refreshes only these provider ids (never polling other providers)
   * and clears only non-auth transient backoff before refreshing.
   */
  providerIds?: string[];
};

export type HostAppOperatorNoticeParams = {
  message: string;
  prompt: string;
  buttonLabel?: string;
  dedupeKey?: string;
};

export type HostAppsBridge = {
  listHostApps: () => Promise<HostAppMountSummary[]>;
  launchHostApp: (id: string, opts?: HostAppLaunchOptions) => Promise<HostAppLaunchResult>;
  reconcileHostApps: (opts?: HostAppReconcileOptions) => Promise<HostAppReconcileResult>;
  getHostAppRuntime: (id: string) => HostAppRuntimeInfo;
  isRestoreHoldActive: () => boolean;
  getProvidersRevision: () => number;
  listDiscoverableProviders: () => HostAppProviderSummary[];
  refreshProviderDiscoveryNow: (opts?: HostAppRefreshDiscoveryOptions) => Promise<void>;
  notifyOperator: (params: HostAppOperatorNoticeParams) => Promise<void>;
};

// ── Operator-only calls (router for hosted customers, T-992c9b4b8aec) ──────
// Each takes the caller's own plugin `api` first; the gateway side answers `operator_only` to any caller the registry
// did not mark as an operator extension (`operator-callers.ts`): a guard against mistakes, not a security boundary.
// Expected refusals resolve as `{ ok: false, code, message }`, never throw, and no message ever holds a key value.

/** Refusal codes every operator-only call can answer. */
export type HostAppOperatorCommonCode = "operator_only" | "invalid_params" | "unavailable";

export type HostAppOperatorRefusal<Code extends string> = { ok: false; code: Code; message: string };

/** A permanent `kind: "app"` row an operator extension owns in `site-mounts.json`. */
export type HostAppEnsureSpec = {
  /** Stable id, `/^[a-z][a-z0-9-]{1,62}$/` (for example `cliproxyapi`). */
  id: string;
  name?: string;
  /** argv[0] is an absolute path. */
  argv: string[];
  /** Absolute, inside the gateway's state directory. */
  cwd: string;
  /** Omit for a portless background service. */
  port?: number;
  /** Non-secret only: stored in `site-mounts.json`. */
  env?: Record<string, string>;
  /** Default true. */
  autostart?: boolean;
};

export type HostAppEnsureResult =
  | { ok: true; id: string; created: boolean; changed: boolean }
  | HostAppOperatorRefusal<HostAppOperatorCommonCode | "id_taken">;

export type HostAppRemoveResult =
  | { ok: true; removed: boolean }
  | HostAppOperatorRefusal<HostAppOperatorCommonCode | "not_owner" | "stop_failed">;

/** A Vault reference as Arc stores it: never a value. */
export type HostAppVaultRef = { source: "vault"; provider: "player-one"; id: string };

export type HostAppRouterConnectParams = {
  /** The router's address, https or http to this computer (for example `http://127.0.0.1:8317`). */
  baseUrl: string;
  /** The Vault item holding the router's management key: its ref or id. */
  managementKeyRef: HostAppVaultRef | string;
};

export type HostAppRouterConnectCode =
  | HostAppOperatorCommonCode
  | "not_router"
  | "router_elsewhere"
  | "refused"
  | "vault_unavailable"
  | "router_refused"
  | "connect_failed"
  | "client_key_not_live";

export type HostAppRouterConnectResult =
  | {
      ok: true;
      provider: "cliproxy";
      profileId: string;
      baseUrl: string;
      clientKeyRef: HostAppVaultRef;
      managementKeyLinked: boolean;
      alreadyConnected: boolean;
      /** True when the router provider row was switched off and stayed off. */
      providerStayedOff?: boolean;
    }
  | HostAppOperatorRefusal<HostAppRouterConnectCode>;

export type HostAppRouterDisconnectResult =
  | {
      ok: true;
      removed: boolean;
      removedProfiles: string[];
      removedVaultItems: string[];
      vaultCleanupPending: boolean;
      routerClientKeyLeftovers?: { label: string; message: string }[];
    }
  | HostAppOperatorRefusal<HostAppOperatorCommonCode | "not_router" | "not_owner">;

export type HostAppSecretGenerateParams = {
  name: string;
  /** Stable per item, scoped to the calling extension (for example `cliproxy-management-key`). */
  sourceId: string;
  /** 16..256, default 48. */
  length?: number;
  /** Default `hex`. */
  format?: "hex" | "base64url" | "alphanumeric";
};

export type HostAppSecretGenerateResult =
  /** `value` is given once, in process, only when the item is made: never logged or put in any result. */
  | { ok: true; created: true; ref: HostAppVaultRef; value: string }
  | { ok: true; created: false; ref: HostAppVaultRef }
  | HostAppOperatorRefusal<HostAppOperatorCommonCode | "vault_unavailable">;

export type HostAppSecretDeleteResult =
  | { ok: true; removed: boolean }
  | HostAppOperatorRefusal<HostAppOperatorCommonCode | "vault_unavailable" | "not_owner" | "in_use">;

/**
 * The only access tiers that ever reach a registered platform caller checker:
 * `"read"` (`operator.read` -> `view`) and `"write"` (`operator.write` -> `login`).
 * Admin, approvals, pairing, and unclassified methods/routes are refused by the
 * gateway (`manage-is-a-persons`) before the checker is called.
 */
export type PlatformCallerTier = "read" | "write";

/** Input passed to the registered platform caller checker on each HTTP call, WS connect, or WS method frame. */
export type PlatformCallerCheckInput =
  | {
      /** Raw bearer token from the HTTP Authorization header. Never log or echo. */
      token: string;
      transport: "http";
      /** Normalized HTTP route identifier, e.g. `"GET /v1/models"` or `"POST /v1/chat/completions"`. */
      route: string;
      tier: PlatformCallerTier;
    }
  | {
      /** Raw platform token from the WebSocket connect frame. Never log or echo. */
      token: string;
      transport: "ws";
      /** `"connect"` during the WebSocket handshake, or the RPC method name (e.g. `"chat.history"`). */
      method: string;
      tier: PlatformCallerTier;
    };

/** Refusal codes a platform caller checker may return on `{ outcome: "refuse" }`. */
export type PlatformCallerRefusalCode =
  | "invalid_token"
  | "manage-is-a-persons"
  | "no-access"
  | "view-only"
  | "check-failed";

/** Answer returned by the registered platform caller checker for one call. */
export type PlatformCallerCheckResult =
  | {
      outcome: "allow";
      /** Verified software actor subject (`act.sub` / `credential.rightsSubject`, e.g. `product:fold` or `instance:<id>`). */
      actor: string;
      /** Token expiry in epoch milliseconds (`exp * 1000`), used to close WS connections on expiry. */
      expiresAtMs: number;
    }
  | {
      outcome: "refuse";
      code: PlatformCallerRefusalCode;
      message: string;
    }
  | {
      outcome: "unavailable";
      /** Retry delay in milliseconds; rounded up to whole seconds (>= 1) for HTTP `Retry-After`. */
      retryAfterMs: number;
      /** Optional caller-facing message; defaults to a standard retry message when omitted. */
      message?: string;
    };

/** Checker registered by the hosting operator extension to verify and authorize software platform tokens. */
export type PlatformCallerChecker = {
  check: (input: PlatformCallerCheckInput) => Promise<PlatformCallerCheckResult>;
};

export type PlatformCallerCheckerRegisterCode = HostAppOperatorCommonCode | "already_registered";

export type PlatformCallerCheckerRegisterResult =
  | { ok: true; unregister: () => void }
  | HostAppOperatorRefusal<PlatformCallerCheckerRegisterCode>;

export type HostAppInstanceTokenParams = {
  /** Target audience (for example `"connect"`). Omit or pass `null` for the default platform API audience. */
  audience?: string | null;
  /** Bypass any cached token and request a fresh client-credentials grant. */
  forceRefresh?: boolean;
};

export type HostAppInstanceTokenCode =
  | HostAppOperatorCommonCode
  | "not_configured"
  | "credentials_refused"
  | "token_unavailable";

export type HostAppInstanceTokenResult =
  | { ok: true; accessToken: string; expiresAtMs?: number }
  | HostAppOperatorRefusal<HostAppInstanceTokenCode>;

/** The gateway's side of the operator-only calls. `caller` is the extension's own `api`, checked at call time. */
export type HostAppsOperatorBridge = {
  ensureHostApp: (caller: unknown, spec: HostAppEnsureSpec) => Promise<HostAppEnsureResult>;
  removeHostApp: (caller: unknown, id: string) => Promise<HostAppRemoveResult>;
  connectRouterAsOperator: (caller: unknown, params: HostAppRouterConnectParams) => Promise<HostAppRouterConnectResult>;
  disconnectRouterAsOperator: (caller: unknown, provider?: string) => Promise<HostAppRouterDisconnectResult>;
  generateOperatorSecret: (
    caller: unknown,
    params: HostAppSecretGenerateParams,
  ) => Promise<HostAppSecretGenerateResult>;
  deleteOperatorSecret: (caller: unknown, ref: HostAppVaultRef | string) => Promise<HostAppSecretDeleteResult>;
  registerPlatformCallerChecker: (
    caller: unknown,
    checker: PlatformCallerChecker,
  ) => PlatformCallerCheckerRegisterResult;
  mintInstanceServiceToken: (
    caller: unknown,
    params?: HostAppInstanceTokenParams,
  ) => Promise<HostAppInstanceTokenResult>;
};

const OPERATOR_BRIDGE_KEY = Symbol.for("player-one.plugins.host-apps-operator-bridge");

const operatorHolder = resolveGlobalSingleton<{ bridge: HostAppsOperatorBridge | null }>(OPERATOR_BRIDGE_KEY, () => ({
  bridge: null,
}));

/** Install (or clear with `null`) the gateway's side of the operator-only calls. */
export function registerHostAppsOperatorBridge(bridge: HostAppsOperatorBridge | null): void {
  operatorHolder.bridge = bridge;
}

/** The installed operator-only bridge, or `null` before the gateway installed it. */
export function getHostAppsOperatorBridge(): HostAppsOperatorBridge | null {
  return operatorHolder.bridge;
}

const BRIDGE_KEY = Symbol.for("player-one.plugins.host-apps-bridge");

const holder = resolveGlobalSingleton<{ bridge: HostAppsBridge | null }>(BRIDGE_KEY, () => ({
  bridge: null,
}));

/** Install (or clear with `null`) the runtime implementation backing `plugin-sdk/host-apps`. */
export function registerHostAppsBridge(bridge: HostAppsBridge | null): void {
  holder.bridge = bridge;
}

/** Read the installed runtime bridge, or `null` before gateway HTTP routes have installed it. */
export function getHostAppsBridge(): HostAppsBridge | null {
  return holder.bridge;
}
