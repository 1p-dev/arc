/**
 * Plugin-SDK seam for host-app boot orchestration and readiness guards
 * (for example hosted CLIProxyAPI early auto-start in `player-one-cloud`).
 *
 * Omitted from ordinary plugin Jiti aliases as defence in depth (hygiene for
 * regular plugins, not a security boundary against in-process code).
 *
 * Leaf-only: delegates to the singleton bridge registered by the gateway at
 * boot, so importing this subpath adds zero runtime or channel fan-out.
 */

import {
  getHostAppsBridge,
  getHostAppsOperatorBridge,
  type HostAppEnsureResult,
  type HostAppEnsureSpec,
  type HostAppInstanceTokenParams,
  type HostAppInstanceTokenResult,
  type HostAppRemoveResult,
  type HostAppRouterConnectParams,
  type HostAppRouterConnectResult,
  type HostAppRouterDisconnectResult,
  type HostAppSecretDeleteResult,
  type HostAppSecretGenerateParams,
  type HostAppSecretGenerateResult,
  type HostAppVaultRef,
  type HostAppLaunchOptions,
  type HostAppLaunchResult,
  type HostAppMountSummary,
  type HostAppOperatorNoticeParams,
  type HostAppProviderSummary,
  type HostAppReconcileOptions,
  type HostAppReconcileResult,
  type HostAppRefreshDiscoveryOptions,
  type HostAppRuntimeInfo,
  type PlatformCallerChecker,
  type PlatformCallerCheckerRegisterResult,
} from "../plugins/host-apps-bridge.js";

export type {
  HostAppEnsureResult,
  HostAppEnsureSpec,
  HostAppInstanceTokenCode,
  HostAppInstanceTokenParams,
  HostAppInstanceTokenResult,
  HostAppOperatorCommonCode,
  HostAppOperatorRefusal,
  HostAppRemoveResult,
  HostAppRouterConnectCode,
  HostAppRouterConnectParams,
  HostAppRouterConnectResult,
  HostAppRouterDisconnectResult,
  HostAppSecretDeleteResult,
  HostAppSecretGenerateParams,
  HostAppSecretGenerateResult,
  HostAppVaultRef,
  HostAppLaunchOptions,
  HostAppLaunchResult,
  HostAppMountSummary,
  HostAppOperatorNoticeParams,
  HostAppProviderSummary,
  HostAppReconcileOptions,
  HostAppReconcileResult,
  HostAppRefreshDiscoveryOptions,
  HostAppRuntimeInfo,
  HostAppSpecSummary,
  HostAppStateSummary,
  HostAppStatus,
  HostAppUrlBindingSummary,
  PlatformCallerCheckInput,
  PlatformCallerCheckResult,
  PlatformCallerChecker,
  PlatformCallerCheckerRegisterCode,
  PlatformCallerCheckerRegisterResult,
  PlatformCallerRefusalCode,
  PlatformCallerTier,
} from "../plugins/host-apps-bridge.js";

function requireBridge() {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    throw new Error("host-apps runtime bridge is not initialised");
  }
  return bridge;
}

/** List durable `kind: "app"` entries from the single `site-mounts.json` registry. */
export async function listHostApps(): Promise<HostAppMountSummary[]> {
  return requireBridge().listHostApps();
}

/** Launch one supervised host-app by id through the single `host-app/supervisor.ts`. */
export async function launchHostApp(id: string, opts?: HostAppLaunchOptions): Promise<HostAppLaunchResult> {
  return requireBridge().launchHostApp(id, opts);
}

/** Run default boot reconciliation for permanent host-apps, optionally skipping already-started ids. */
export async function reconcileHostApps(opts?: HostAppReconcileOptions): Promise<HostAppReconcileResult> {
  return requireBridge().reconcileHostApps(opts);
}

/** Read in-memory supervisor runtime state for a host-app (sub-millisecond, no I/O). */
export function getHostAppRuntime(id: string): HostAppRuntimeInfo {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    return { running: false, awaitingRespawn: false };
  }
  return bridge.getHostAppRuntime(id);
}

/** True when a restored instance is held waiting for Go live (apps stay paused until then). */
export function isHostAppRestoreHoldActive(): boolean {
  const bridge = getHostAppsBridge();
  return bridge ? bridge.isRestoreHoldActive() : false;
}

/** Monotonic in-process revision of `providers.db` (zero I/O; bumps on provider store writes). */
export function getHostAppProvidersRevision(): number {
  const bridge = getHostAppsBridge();
  return bridge ? bridge.getProvidersRevision() : 0;
}

/** Read enabled discoverable provider connections with their current cached model count. */
export function listDiscoverableProviders(): HostAppProviderSummary[] {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    return [];
  }
  return bridge.listDiscoverableProviders();
}

/** Refresh targeted provider(s) without polling other providers or clearing auth-refusal backoff. */
export async function refreshProviderDiscoveryNow(opts?: HostAppRefreshDiscoveryOptions): Promise<void> {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    return;
  }
  await bridge.refreshProviderDiscoveryNow(opts);
}

/** Surface an operator-visible bell notice (best-effort, never throws). */
export async function notifyHostAppOperator(params: HostAppOperatorNoticeParams): Promise<void> {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    return;
  }
  await bridge.notifyOperator(params);
}

// ── Operator-only calls (router for hosted customers, T-992c9b4b8aec) ──────
// Each takes the calling extension's own plugin `api` (the object `register(api)` received) first. The gateway checks
// it at call time and answers `operator_only` to anything that is not an operator extension's api: a guard against
// mistakes, not a security boundary (every plugin shares the gateway's process). Expected refusals
// resolve as `{ ok: false, code, message }`. On a gateway older than these calls they are not exported at all: import
// this subpath as a namespace and check `typeof hostApps.ensureHostApp === "function"`.

const OPERATOR_BRIDGE_MISSING = {
  ok: false,
  code: "unavailable",
  message: "host-apps operator bridge is not initialised",
} as const;

/** Register, or update in place, a permanent app this operator extension owns. Registers only; launches nothing. */
export async function ensureHostApp(api: object, spec: HostAppEnsureSpec): Promise<HostAppEnsureResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.ensureHostApp(api, spec) : OPERATOR_BRIDGE_MISSING;
}

/** Stop, then remove, an app this operator extension made. No such app: `removed: false`. */
export async function removeHostApp(api: object, id: string): Promise<HostAppRemoveResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.removeHostApp(api, id) : OPERATOR_BRIDGE_MISSING;
}

/** `connect_router` for the operator: the same steps, no confirm. Needs the gateway listening. */
export async function connectRouterAsOperator(
  api: object,
  params: HostAppRouterConnectParams,
): Promise<HostAppRouterConnectResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.connectRouterAsOperator(api, params) : OPERATOR_BRIDGE_MISSING;
}

/** `providers.delete` on a CLIProxyAPI row (default `cliproxy`): its accounts, minted key and row go. */
export async function disconnectRouterAsOperator(
  api: object,
  provider?: string,
): Promise<HostAppRouterDisconnectResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.disconnectRouterAsOperator(api, provider) : OPERATOR_BRIDGE_MISSING;
}

/** Make an operator-held Vault secret; its value is given once, in process, only when it is made. */
export async function generateOperatorSecret(
  api: object,
  params: HostAppSecretGenerateParams,
): Promise<HostAppSecretGenerateResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.generateOperatorSecret(api, params) : OPERATOR_BRIDGE_MISSING;
}

/** Delete a Vault secret this operator extension made; refused while it is still in use. */
export async function deleteOperatorSecret(
  api: object,
  ref: HostAppVaultRef | string,
): Promise<HostAppSecretDeleteResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.deleteOperatorSecret(api, ref) : OPERATOR_BRIDGE_MISSING;
}

/**
 * Register the single platform caller checker for software presenting exchanged platform tokens.
 * Refuses ordinary plugins (`operator_only`) and refuses a second active registration (`already_registered`).
 */
export function registerPlatformCallerChecker(
  api: object,
  checker: PlatformCallerChecker,
): PlatformCallerCheckerRegisterResult {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.registerPlatformCallerChecker(api, checker) : OPERATOR_BRIDGE_MISSING;
}

/**
 * Mint a short-lived client-credentials JWT for this installation using the
 * gateway's Vault-managed OIDC client credentials. Refuses ordinary plugins
 * (`operator_only`). The raw client secret is never returned.
 */
export async function mintInstanceServiceToken(
  api: object,
  params?: HostAppInstanceTokenParams,
): Promise<HostAppInstanceTokenResult> {
  const bridge = getHostAppsOperatorBridge();
  return bridge ? bridge.mintInstanceServiceToken(api, params) : OPERATOR_BRIDGE_MISSING;
}

/** True on Arc builds that keep a free trial until an allowed empty CLIProxyAPI router has a model. */
export const HOSTED_ROUTER_EMPTY_KEEPS_TRIAL = true;
