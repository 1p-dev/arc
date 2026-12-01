/**
 * Operator-only plugin-SDK seam for host-app boot orchestration and readiness
 * guards (for example hosted CLIProxyAPI early auto-start in `player-one-cloud`).
 *
 * Leaf-only: delegates to the singleton bridge registered by the gateway at
 * boot, so importing this subpath adds zero runtime or channel fan-out.
 */

import {
  getHostAppsBridge,
  type HostAppLaunchOptions,
  type HostAppLaunchResult,
  type HostAppMountSummary,
  type HostAppOperatorNoticeParams,
  type HostAppProviderSummary,
  type HostAppReconcileOptions,
  type HostAppReconcileResult,
  type HostAppRefreshDiscoveryOptions,
  type HostAppRuntimeInfo,
} from "../plugins/host-apps-bridge.js";

export type {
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

/** Read enabled discoverable provider connections with their current cached model count. */
export function listDiscoverableProviders(): HostAppProviderSummary[] {
  const bridge = getHostAppsBridge();
  if (!bridge) {
    return [];
  }
  return bridge.listDiscoverableProviders();
}

/** Clear backoff for targeted provider(s) and await a fresh provider discovery pass. */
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
